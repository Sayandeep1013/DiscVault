//! The icon by the clock (the system tray). Closing the window hides it and
//! DiscVault keeps running here, so an upload or download carries on; the
//! icon's menu opens the window again or quits for real.

use std::sync::mpsc::Sender;

use eframe::egui;

/// What the tray (or a second launch of DiscVault) asks the window to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask {
    Open,
    Quit,
}

#[cfg(windows)]
pub struct Tray {
    icon: tray_icon::TrayIcon,
    tooltip: String,
}

#[cfg(windows)]
impl Tray {
    /// Puts the icon in the tray. `None` if Windows refused: the caller then
    /// lets the close button quit as before, so the app never gets lost.
    /// Call on the window's thread: the icon's messages arrive through its loop.
    pub fn new(ctx: &egui::Context, asks: &Sender<Ask>) -> Option<Self> {
        use tray_icon::{
            menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
            Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent,
        };

        let open = MenuItem::with_id("open", "Open DiscVault", true, None);
        let quit = MenuItem::with_id("quit", "Quit DiscVault", true, None);
        let menu = Menu::with_items(&[&open, &PredefinedMenuItem::separator(), &quit]).ok()?;
        let image = Icon::from_rgba(include_bytes!("../assets/icon/window-64.rgba").to_vec(), 64, 64).ok()?;
        let icon = TrayIconBuilder::new()
            .with_icon(image)
            .with_tooltip("DiscVault")
            .with_menu(Box::new(menu))
            // a left click opens the window; the menu is on the right button
            .with_menu_on_left_click(false)
            .build()
            .ok()?;

        // Both handlers run on the window's thread, inside its message loop.
        // They hand the request over and wake the app, which handles it even
        // while the window is hidden (eframe then runs `App::logic` only).
        let (tx, wake) = (asks.clone(), ctx.clone());
        TrayIconEvent::set_event_handler(Some(move |event| {
            let open = matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            );
            if open {
                let _ = tx.send(Ask::Open);
                wake.request_repaint();
            }
        }));
        let (tx, wake) = (asks.clone(), ctx.clone());
        MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
            let ask = if event.id == "open" {
                Ask::Open
            } else if event.id == "quit" {
                Ask::Quit
            } else {
                return;
            };
            let _ = tx.send(ask);
            wake.request_repaint();
        })));

        Some(Self {
            icon,
            tooltip: "DiscVault".to_owned(),
        })
    }

    /// The text shown when the pointer rests on the icon.
    pub fn set_tooltip(&mut self, text: String) {
        if text != self.tooltip {
            let _ = self.icon.set_tooltip(Some(&text));
            self.tooltip = text;
        }
    }
}

/// Elsewhere there is no tray: closing the window quits.
#[cfg(not(windows))]
pub struct Tray;

#[cfg(not(windows))]
impl Tray {
    pub fn new(_ctx: &egui::Context, _asks: &Sender<Ask>) -> Option<Self> {
        None
    }

    pub fn set_tooltip(&mut self, _text: String) {}
}

/// "DiscVault", or how many transfers are running.
pub fn tooltip(active: usize) -> String {
    match active {
        0 => "DiscVault".to_owned(),
        1 => "DiscVault: 1 transfer running".to_owned(),
        n => format!("DiscVault: {n} transfers running"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tooltip_counts_transfers() {
        assert_eq!(tooltip(0), "DiscVault");
        assert_eq!(tooltip(1), "DiscVault: 1 transfer running");
        assert_eq!(tooltip(3), "DiscVault: 3 transfers running");
    }
}
