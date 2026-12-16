//! The icon by the clock (ARCHITECTURE §3.2): Open and Quit, a left click
//! opens the window, and the tooltip says when transfers are running. The app
//! keeps running here while the window is hidden or destroyed.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    App, AppHandle,
};

use crate::window;

pub const TRAY: &str = "main";

pub fn build(app: &App) -> tauri::Result<TrayIcon> {
    let open = MenuItemBuilder::with_id("open", format!("Open {}", crate::app_name())).build(app)?;
    let quit = MenuItemBuilder::with_id("quit", format!("Quit {}", crate::app_name())).build(app)?;
    let menu = MenuBuilder::new(app).items(&[&open, &quit]).build()?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip(tooltip(false))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => window::show_later(app),
            "quit" => app.exit(0),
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
