#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")] // no console window in release

//! DiscVault Next: the Tauri 2 desktop app over the same engine as the
//! released egui app (ARCHITECTURE §2.4). Preview only (T1.4): the file list,
//! uploads by path (Explorer drops), cancel, the tray. It runs as its own
//! profile so it never touches the installed DiscVault (`profile`).

mod bridge;
mod commands;
mod profile;
mod tray;
mod window;

use std::sync::{atomic::AtomicBool, Arc, OnceLock};

use discvault_engine::{
    platform, store,
    worker::{Commands, Worker},
};
use tauri::RunEvent;

/// What the commands reach.
pub struct Shell {
    pub commands: Commands,
    pub bridge: Arc<bridge::Bridge>,
    /// `start` was called (once per run, not once per window).
    pub started: AtomicBool,
}

fn main() {
    // First, before any window: Setup and the updater start the exe with their
    // own arguments, and may end or restart this process (as crates/app).
    velopack::VelopackApp::build().run();
    let dir = profile::isolate();

    // One copy per profile. A second launch asks this one to show its window.
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    if !platform::single_instance(|| {
        if let Some(app) = APP.get() {
            window::show(app);
        }
    }) {
        return;
    }

    let pieces = store::load_settings(&dir).map_or(2, |s| s.prefs.pieces_at_once);
    // The worker wakes nobody: the bridge thread blocks on its events.
    let worker = match Worker::start(Arc::new(|| {}), dir, pieces) {
        Ok(w) => w,
        Err(e) => {
            tracing::error!("couldn't start the engine: {e}");
            return;
        }
    };
    // Tauri's async work runs on the engine's runtime instead of a second one.
    if shared_runtime() {
        tauri::async_runtime::set(worker.handle());
    }
    let shell = Arc::new(Shell {
        commands: worker.commands(),
        bridge: Arc::new(bridge::Bridge::default()),
        started: AtomicBool::new(false),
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
        ])
        .on_window_event(window::on_event)
        .setup(move |app| {
            tray::build(app)?;
            window::build(app.handle())?;
            let handle = app.handle().clone();
            let watch = shell.bridge.clone();
            bridge::spawn(worker, shell.bridge.clone(), move || {
                tray::transfers_changed(&handle, watch.busy());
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

/// Whether Tauri shares the engine's Tokio runtime. CI's test-hooks build can
/// turn it off (`DISCVAULT_TAURI_RUNTIME=own`) to compare.
fn shared_runtime() -> bool {
    #[cfg(feature = "test-hooks")]
    if std::env::var("DISCVAULT_TAURI_RUNTIME").is_ok_and(|v| v == "own") {
        return false;
    }
    true
}

/// The window couldn't be made, most likely because WebView2 is missing
/// (stripped or LTSC Windows). Say so instead of vanishing (ARCHITECTURE §3.1).
fn no_webview(e: &tauri::Error) {
    tracing::error!("couldn't start the window: {e}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let text = wide(&format!(
            "DiscVault Next couldn't open its window. It needs Microsoft Edge WebView2, \
             which comes with Windows 10 and 11.\n\nGet it from \
             https://developer.microsoft.com/microsoft-edge/webview2/\n\n({e})"
        ));
        let title = wide("DiscVault Next");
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
