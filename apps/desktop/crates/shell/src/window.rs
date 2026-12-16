//! The main window: made in code (not in tauri.conf.json) so the shell picks
//! WebView2's data folder and can destroy and remake the window for the tray
//! (ARCHITECTURE §2.4, §5).
//!
//! Closing hides the window to the tray and asks WebView2 for its low memory
//! target. After `DESTROY_AFTER` hidden, the window and its webview are
//! destroyed, which ends WebView2's processes; only the engine stays. Opening
//! it again from the tray (or a second launch) makes a new one, which
//! subscribes and gets the snapshot.

use std::{
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Duration,
};

use discvault_engine::store;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const MAIN: &str = "main";

/// Hidden this long, the window is destroyed (ARCHITECTURE §3.2).
const DESTROY_AFTER: Duration = Duration::from_secs(60);

/// Goes up each time the window hides or shows, so a destroy timer started
/// for an earlier hide does nothing.
static HIDES: AtomicU64 = AtomicU64::new(0);

/// The window is minimized (WebView2 told it isn't visible).
static MINIMIZED: AtomicBool = AtomicBool::new(false);

/// Opens the main window, or brings the existing one back. Call it off the
/// main thread when it may have to build a window (WebView2 deadlocks when a
/// webview is made inside an event handler on the main thread).
pub fn show(app: &AppHandle) {
    HIDES.fetch_add(1, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window(MAIN) {
        memory_target(&window, false);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    if let Err(e) = build(app) {
        tracing::error!("couldn't open the window: {e}");
    }
}

/// `show` on a thread of its own, for event handlers on the main thread.
pub fn show_later(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("show-window".into())
        .spawn(move || show(&app));
}

/// The window title and tray tooltip: "DiscVault", or "DiscVault Next (preview)".
pub fn title() -> String {
    match crate::edition() {
        crate::Edition::Release => crate::app_name().to_owned(),
        crate::Edition::Preview => format!("{} (preview)", crate::app_name()),
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title(title())
        .inner_size(1120.0, 720.0)
        .min_inner_size(720.0, 480.0)
        // WebView2's cache with DiscVault's data, not under %LOCALAPPDATA%\<identifier>
        .data_directory(store::data_dir().join("webview"));
    #[cfg(feature = "test-hooks")]
    let builder = test_hooks(builder);
    builder.build()
}

/// CI only: the JS drop hook, and WebView2's remote debugging through Tauri's
/// own setting when `DISCVAULT_CDP_PORT` is set (the e2e-ui fallback when the
/// `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` route gives no port). Setting
/// browser args replaces wry's defaults, so they are repeated here.
#[cfg(feature = "test-hooks")]
fn test_hooks<'a>(
    builder: WebviewWindowBuilder<'a, tauri::Wry, AppHandle>,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    // the hook flag, and a record of what went wrong while the page loaded
    // (script errors, rejected promises, CSP violations) for e2e-ui to print
    let builder = builder.initialization_script(
        r#"window.__DISCVAULT_TEST_HOOKS__ = true;
window.__bootErrors = [];
addEventListener("error", (e) => window.__bootErrors.push("error: " + (e.message || (e.target && (e.target.src || e.target.href)) || e)), true);
addEventListener("unhandledrejection", (e) => window.__bootErrors.push("rejection: " + String(e.reason && (e.reason.stack || e.reason))));
document.addEventListener("securitypolicyviolation", (e) => window.__bootErrors.push("csp: " + e.violatedDirective + " blocked " + e.blockedURI));"#,
    );
    match std::env::var("DISCVAULT_CDP_PORT")
        .ok()
        .and_then(|p| p.trim().parse::<u16>().ok())
    {
        Some(port) => builder.additional_browser_args(&format!(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={port}"
        )),
        None => builder,
    }
}

/// Close hides to the tray (unless Settings says closing quits); the webview
/// is destroyed after a while hidden.
pub fn on_event(window: &tauri::Window, event: &WindowEvent) {
    match event {
        WindowEvent::CloseRequested { api, .. } if window.label() == MAIN => {
            let quits = store::load_settings(&store::data_dir()).is_some_and(|s| s.prefs.close_quits);
            api.prevent_close();
            if quits {
                crate::tray::quit(window.app_handle());
            } else {
                hide(window.app_handle());
            }
        }
        // Minimized, WebView2 doesn't know either: tell it, as when hidden.
        WindowEvent::Resized(_) if window.label() == MAIN => {
            let minimized = window.is_minimized().unwrap_or(false);
            if MINIMIZED.swap(minimized, Ordering::SeqCst) != minimized {
                if let Some(webview) = window.app_handle().get_webview_window(MAIN) {
                    memory_target(&webview, minimized);
                }
            }
        }
        WindowEvent::Destroyed => {
            if let Some(shell) = window.app_handle().try_state::<std::sync::Arc<crate::Shell>>() {
                shell.bridge.forget(window.label());
            }
        }
        _ => {}
    }
}

fn hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    let _ = window.hide();
    memory_target(&window, true);
    let hide = HIDES.fetch_add(1, Ordering::SeqCst) + 1;
    let after = destroy_after();
    let app = app.clone();
    let _ = std::thread::Builder::new().name("tray-destroy".into()).spawn(move || {
        std::thread::sleep(after);
        if HIDES.load(Ordering::SeqCst) != hide {
            return; // shown again (or hidden again) meanwhile
        }
        if let Some(window) = app.get_webview_window(MAIN) {
            if !window.is_visible().unwrap_or(true) {
                tracing::info!("hidden for {after:?}: destroying the webview");
                let _ = window.destroy();
            }
        }
    });
}

fn destroy_after() -> Duration {
    #[cfg(feature = "test-hooks")]
    if let Some(secs) = std::env::var("DISCVAULT_TRAY_DESTROY_SECS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        return Duration::from_secs(secs);
    }
    DESTROY_AFTER
}

/// While the window is hidden: WebView2 told it isn't visible, which stops
/// its rendering and throttles the page's timers and animations, and its
/// memory usage target low. Both undone when shown. Hiding the host window
/// alone doesn't tell WebView2 (the owner's laptop kept painting at ~10 % of
/// a core with the window in the tray, 16 Dec).
///
/// Tauri has no setting for either; both go through `with_webview`. The
/// memory target needs `ICoreWebView2_19` (runtime 114 or later; older
/// runtimes lack it and only the visibility changes).
#[cfg(windows)]
fn memory_target(window: &WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;
    let level = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    let _ = window.with_webview(move |webview| {
        let controller = webview.controller();
        // SAFETY: COM calls on the live controller, on the main thread where
        // `with_webview` runs this closure.
        if let Err(e) = unsafe { controller.SetIsVisible(!low) } {
            tracing::info!("WebView2 visibility not set: {e}");
        }
        // SAFETY: as above.
        let set = unsafe {
            controller
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_19>())
                .and_then(|core| core.SetMemoryUsageTargetLevel(level))
        };
        if let Err(e) = set {
            tracing::info!("WebView2 memory target not set: {e}");
        }
    });
}

#[cfg(not(windows))]
fn memory_target(_window: &WebviewWindow, _low: bool) {}
