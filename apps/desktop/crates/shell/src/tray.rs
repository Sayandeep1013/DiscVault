//! The icon by the clock (ARCHITECTURE §3.2): Open and Quit, a left click
//! opens the window, and the tooltip says when transfers are running. The app
//! keeps running here while the window is hidden or destroyed.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager,
};

use crate::window;

pub const TRAY: &str = "main";

pub fn build(app: &App) -> tauri::Result<TrayIcon> {
    let open_item = MenuItemBuilder::with_id("open", format!("Open {}", crate::app_name())).build(app)?;
    let quit_item = MenuItemBuilder::with_id("quit", format!("Quit {}", crate::app_name())).build(app)?;
    let menu = MenuBuilder::new(app).items(&[&open_item, &quit_item]).build()?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip(tooltip(false))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => window::show_later(app),
            "quit" => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                window::show_later(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)
}

/// Quit from the tray (or closing the window with "Closing quits" on). While
/// uploads or downloads run it asks first: they carry on at the next start,
/// but a quit by mistake shouldn't stop them.
pub fn quit(app: &AppHandle) {
    let busy = app
        .try_state::<std::sync::Arc<crate::Shell>>()
        .is_some_and(|shell| shell.bridge.busy());
    if !busy {
        app.exit(0);
        return;
    }
    // a message box blocks: not on the main thread, which runs the windows
    let app = app.clone();
    let _ = std::thread::Builder::new().name("quit-prompt".into()).spawn(move || {
        if confirm_quit() {
            app.exit(0);
        }
    });
}

#[cfg(windows)]
fn confirm_quit() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_SETFOREGROUND, MB_YESNO,
    };
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let name = crate::app_name();
    let text = wide(&format!(
        "Uploads or downloads are still running.\n\nQuit {name} anyway? They carry on the next time {name} starts."
    ));
    let title = wide(name);
    // SAFETY: both strings are NUL-terminated and outlive the call.
    let answer = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2 | MB_SETFOREGROUND,
        )
    };
    answer == IDYES
}

#[cfg(not(windows))]
fn confirm_quit() -> bool {
    true
}

/// Updates the tooltip when transfers start or all end.
pub fn transfers_changed(app: &AppHandle, active: bool) {
    static SHOWN: AtomicBool = AtomicBool::new(false);
    if SHOWN.swap(active, Ordering::SeqCst) == active {
        return;
    }
    if let Some(tray) = app.tray_by_id(TRAY) {
        let _ = tray.set_tooltip(Some(tooltip(active)));
    }
}

fn tooltip(active: bool) -> String {
    let name = window::title();
    if active {
        format!("{name}: transfers running")
    } else {
        name
    }
}
