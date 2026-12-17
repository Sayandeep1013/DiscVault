//! DiscVault's Tauri 2 desktop app over the engine (ARCHITECTURE §2.4).
//!
//! Two exes from this one library:
//! - `DiscVault.exe` (`src/main.rs`), the released app from 0.2 on. Same
//!   identity as 0.1.x (§4.3): `%APPDATA%\DiscVault`, the `DiscVault/session`
//!   credential, `Local\DiscVault.running`, so an updated copy stays signed in.
//! - `DiscVaultNext.exe` (`src/next.rs`), the preview CI builds for trying a
//!   change next to an installed DiscVault: it runs as profile `next`
//!   (`profile`) and never touches the installed copy's data or sign-in.

mod actions;
mod bridge;
mod commands;
mod links;
mod profile;
mod settings;
mod tray;
mod updates;
mod walk;
mod window;

use std::{
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc, OnceLock},
};

use discvault_engine::{accounts::Engine, model::AppUpdate, platform, store, wire::DriveEvent};
use tauri::RunEvent;

/// Which exe this is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Edition {
    /// `DiscVault.exe`, installed and updated by Velopack.
    Release,
    /// `DiscVaultNext.exe`, CI's preview: its own profile.
    Preview,
}

static EDITION: OnceLock<Edition> = OnceLock::new();

pub(crate) fn edition() -> Edition {
    *EDITION.get().unwrap_or(&Edition::Release)
}

/// The name in titles, the tray and messages.
pub(crate) fn app_name() -> &'static str {
    match edition() {
        Edition::Release => "DiscVault",
        Edition::Preview => "DiscVault Next",
    }
}

/// The accounts engine, shared by the commands and the bridge thread. Its
/// event receiver isn't `Sync`, so it sits behind a lock; every call only
/// hands work to the engine's runtime and returns.
pub struct EngineCell(std::sync::Mutex<Engine>);

impl EngineCell {
    /// Takes the engine's events out for the bridge thread.
    pub fn split(mut engine: Engine) -> (Self, std::sync::mpsc::Receiver<discvault_engine::accounts::Out>) {
        let events = std::mem::replace(&mut engine.events, std::sync::mpsc::channel().1);
        (Self(std::sync::Mutex::new(engine)), events)
    }

    fn get(&self) -> std::sync::MutexGuard<'_, Engine> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// To the active account (a transfer's buttons: to the one that has it).
    pub fn send(&self, cmd: discvault_engine::worker::Cmd) {
        self.get().send(cmd);
    }

    /// To one account, by id or name.
    pub fn send_to(&self, account: &str, cmd: discvault_engine::worker::Cmd) {
        self.get().send_to(account, cmd);
    }

    pub fn ask(&self, ask: discvault_engine::model::AccountAsk) {
        self.get().ask(ask);
    }

    pub fn folders(&self, account: Option<&str>) -> Option<discvault_engine::folders::Folders> {
        self.get().folders(account)
    }

    pub fn accounts(&self) -> Vec<discvault_engine::model::AccountRow> {
        self.get().accounts()
    }

    pub fn handle(&self) -> tauri::async_runtime::TokioHandle {
        self.get().handle()
    }

    /// The DiscVault server's address (the website's too).
    pub fn site(&self) -> String {
        self.get().site()
    }
}

/// What the commands reach.
pub struct Shell {
    /// Every signed-in account at once (`accounts::Engine`).
    pub engine: Arc<EngineCell>,
    pub bridge: Arc<bridge::Bridge>,
    /// `start` was called (once per run, not once per window).
    pub started: AtomicBool,
    /// `events.log` in the data folder: what kept the app busy (bridge, `diag`).
    pub log: PathBuf,
    /// The data folder (`settings.json`).
    pub dir: PathBuf,
}

pub fn run(edition: Edition) {
    // First, before any window: Setup and the updater start the exe with their
    // own arguments, and may end or restart this process (as 0.1.x did). Setup
    // registers discvault:// links for this exe; uninstalling removes them.
    #[allow(unused_mut)] // the hooks are Windows-only
    let mut setup = velopack::VelopackApp::build();
    #[cfg(windows)]
    {
        setup = setup
            .on_after_install_fast_callback(|_| links::register_this_exe())
            .on_before_uninstall_fast_callback(|_| {
                if let Ok(exe) = std::env::current_exe() {
                    links::unregister(&exe);
                }
            });
    }
    setup.run();
    let _ = EDITION.set(edition);
    // a profile given from outside (tests, live drivers), before the preview sets its own
    let profile_given = std::env::var("DISCVAULT_PROFILE").is_ok_and(|p| !p.trim().is_empty());
    let dir = match edition {
        Edition::Preview => profile::isolate(),
        Edition::Release => store::data_dir(),
    };

    // `DiscVault.exe --self-check <file>`: what this copy would load, for the
    // migration job (ARCHITECTURE §4.3). Writes the file and ends.
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a == "--self-check") {
        let out = args.get(i + 1).map(PathBuf::from);
        std::process::exit(match out.map(|out| updates::self_check(&dir, &out)) {
            Some(Ok(())) => 0,
            _ => 2,
        });
    }

    // A discvault:// link (Windows starts the exe with it) goes to the inbox
    // first, so whichever copy runs finds it when asked to show its window.
    if let Some(url) = links::from_args(&args) {
        links::post(&dir, url);
    }

    // One copy per profile. A second launch asks this one to show its window
    // (and to take the link it left, if any).
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    let inbox = dir.clone();
    if !platform::single_instance(move || {
        if let Some(app) = APP.get() {
            links::receive(app, &inbox);
            window::show(app);
        }
    }) {
        return;
    }
    // discvault:// opens this copy from now on (repaired if the exe moved)
    if links::should_register(profile_given) {
        links::register_this_exe();
    }

    let settings = store::load_settings(&dir);
    let pieces = settings.as_ref().map_or(2, |s| s.prefs.pieces_at_once);
    let keep_awake = settings.as_ref().is_some_and(|s| s.prefs.keep_awake);
    // The engine wakes nobody: the bridge thread blocks on its events. It
    // runs every signed-in account; the 0.1.x sign-in is the first, in place.
    let engine = match Engine::start(Arc::new(|| {}), pieces) {
        Ok(e) => e,
        Err(e) => {
            tracing::error!("couldn't start the engine: {e}");
            return;
        }
    };
    let (engine, events) = EngineCell::split(engine);
    let engine = Arc::new(engine);
    if edition == Edition::Release {
        updates::check_if_due(&dir, settings, |cmd| engine.send(cmd));
    }
    // Tauri's async work runs on the engine's runtime instead of a second one.
    // The bridge thread keeps the engine, and so the runtime, alive.
    tauri::async_runtime::set(engine.handle());
    let shell = Arc::new(Shell {
        engine: engine.clone(),
        bridge: Arc::new(bridge::Bridge::default()),
        started: AtomicBool::new(false),
        log: dir.join("events.log"),
        dir: dir.clone(),
    });

    let app = tauri::Builder::default()
        .manage(shell.clone())
        .invoke_handler(tauri::generate_handler![
            commands::subscribe,
            commands::start,
            commands::sign_in,
            commands::list,
            commands::upload,
            commands::cancel,
            commands::diag,
            commands::retry,
            commands::resume,
            links::take_link,
            commands::about,
            commands::pick_channel,
            commands::check_for_updates,
            commands::restart_to_update,
            commands::walk_paths,
            commands::accounts,
            commands::add_account,
            commands::cancel_add_account,
            commands::switch_account,
            commands::sign_out_account,
            commands::account_catalogues,
            commands::settings,
            commands::set_settings,
            commands::pick_download_folder,
            commands::folder_upload,
            commands::folder_download,
            commands::folder_cancel,
            commands::pick_files,
            commands::pick_folder,
            commands::download_file,
            actions::drive_folders,
            actions::create_folder,
            actions::rename_item,
            actions::move_items,
            actions::star_items,
            actions::trash_items,
            actions::restore_items,
            actions::delete_forever,
            actions::empty_trash,
            actions::trash_list,
            actions::starred,
            actions::recent,
            actions::plan_upload,
            actions::members,
            actions::invites,
            actions::make_invite,
            actions::revoke_invite,
            actions::remove_member,
            actions::preview_invite,
            actions::accept_invite,
        ])
        .on_window_event(window::on_event)
        .setup(move |app| {
            tray::build(app)?;
            window::build(app.handle())?;
            let handle = app.handle().clone();
            let watch = shell.bridge.clone();
            let mut awake = false;
            bridge::spawn(
                events,
                engine,
                shell.bridge.clone(),
                Some(shell.log.clone()),
                move |events| {
                    if events
                        .iter()
                        .any(|e| matches!(e, DriveEvent::Update(AppUpdate::Restarting)))
                    {
                        // Velopack installs the update once this process ends
                        handle.exit(0);
                        return;
                    }
                    if !events.iter().any(|e| {
                        matches!(
                            e,
                            DriveEvent::Transfer(_)
                                | DriveEvent::TransferGone { .. }
                                | DriveEvent::Batch(_)
                                | DriveEvent::AccountSignedOut(_)
                        )
                    }) {
                        return;
                    }
                    let busy = watch.busy();
                    tray::transfers_changed(&handle, busy);
                    // Keep the PC awake while anything moves (as 0.1.x). It's a
                    // per-thread flag, and this runs on the bridge thread, which
                    // lives as long as the app.
                    let want = keep_awake && busy;
                    if want != awake {
                        platform::keep_awake(want);
                        awake = want;
                    }
                },
            );
            let _ = APP.set(app.handle().clone());
            // the link this copy was started with (or one left since)
            links::receive(app.handle(), &shell.dir);
            Ok(())
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(e) => {
            no_webview(&e);
            return;
        }
    };
    app.run(|_app, event| {
        // The last window was destroyed for the tray: keep running. Quit
        // (tray) asks with an exit code and goes through.
        if let RunEvent::ExitRequested { code: None, api, .. } = event {
            api.prevent_exit();
        }
    });
}

/// The window couldn't be made, most likely because WebView2 is missing
/// (stripped or LTSC Windows). Say so instead of vanishing (ARCHITECTURE §3.1).
fn no_webview(e: &tauri::Error) {
    tracing::error!("couldn't start the window: {e}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let name = app_name();
        let text = wide(&format!(
            "{name} couldn't open its window. It needs Microsoft Edge WebView2, \
             which comes with Windows 10 and 11.\n\nGet it from \
             https://developer.microsoft.com/microsoft-edge/webview2/\n\n({e})"
        ));
        let title = wide(name);
        // SAFETY: both strings are NUL-terminated and outlive the call.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONERROR,
            )
        };
    }
}
