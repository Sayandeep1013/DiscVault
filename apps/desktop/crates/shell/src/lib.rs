//! DiscVault's Tauri 2 desktop app over the engine (ARCHITECTURE §2.4).
//!
//! Two exes from this one library:
//! - `DiscVault.exe` (`src/main.rs`), the released app from 0.2 on. Same
//!   identity as 0.1.x (§4.3): `%APPDATA%\DiscVault`, the `DiscVault/session`
//!   credential, `Local\DiscVault.running`, so an updated copy stays signed in.
//! - `DiscVaultNext.exe` (`src/next.rs`), the preview CI builds for trying a
//!   change next to an installed DiscVault: it runs as profile `next`
//!   (`profile`) and never touches the installed copy's data or sign-in.

mod bridge;
mod commands;
mod profile;
mod tray;
mod updates;
mod walk;
mod window;

use std::{
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc, OnceLock},
};

use discvault_engine::{
    model::AppUpdate,
    platform, store,
    wire::DriveEvent,
    worker::{Commands, Worker},
};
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

/// What the commands reach.
pub struct Shell {
    pub commands: Commands,
    pub bridge: Arc<bridge::Bridge>,
    /// `start` was called (once per run, not once per window).
    pub started: AtomicBool,
    /// `events.log` in the data folder: what kept the app busy (bridge, `diag`).
    pub log: PathBuf,
}

pub fn run(edition: Edition) {
    // First, before any window: Setup and the updater start the exe with their
    // own arguments, and may end or restart this process (as 0.1.x did).
    velopack::VelopackApp::build().run();
    let _ = EDITION.set(edition);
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

    // One copy per profile. A second launch asks this one to show its window.
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    if !platform::single_instance(|| {
        if let Some(app) = APP.get() {
            window::show(app);
        }
    }) {
        return;
    }

    let settings = store::load_settings(&dir);
    let pieces = settings.as_ref().map_or(2, |s| s.prefs.pieces_at_once);
    let keep_awake = settings.as_ref().is_some_and(|s| s.prefs.keep_awake);
    // The worker wakes nobody: the bridge thread blocks on its events.
    let worker = match Worker::start(Arc::new(|| {}), dir.clone(), pieces) {
        Ok(w) => w,
        Err(e) => {
            tracing::error!("couldn't start the engine: {e}");
            return;
        }
    };
    if edition == Edition::Release {
        updates::check_if_due(&dir, settings, &worker.commands());
    }
    // Tauri's async work runs on the engine's runtime instead of a second one.
    // The bridge thread keeps the Worker, and so the runtime, alive.
    tauri::async_runtime::set(worker.handle());
    let shell = Arc::new(Shell {
        commands: worker.commands(),
        bridge: Arc::new(bridge::Bridge::default()),
        started: AtomicBool::new(false),
        log: dir.join("events.log"),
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
            commands::about,
            commands::pick_channel,
            commands::check_for_updates,
            commands::restart_to_update,
            commands::walk_paths,
        ])
        .on_window_event(window::on_event)
        .setup(move |app| {
            tray::build(app)?;
            window::build(app.handle())?;
            let handle = app.handle().clone();
            let watch = shell.bridge.clone();
            let mut awake = false;
            bridge::spawn(worker, shell.bridge.clone(), Some(shell.log.clone()), move |events| {
                if events
                    .iter()
                    .any(|e| matches!(e, DriveEvent::Update(AppUpdate::Restarting)))
                {
                    // Velopack installs the update once this process ends
                    handle.exit(0);
                    return;
                }
                if !events
                    .iter()
                    .any(|e| matches!(e, DriveEvent::Transfer(_) | DriveEvent::TransferGone(_)))
                {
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
            });
            let _ = APP.set(app.handle().clone());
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
