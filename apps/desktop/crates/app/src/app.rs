//! The window. Draws the model each frame and carries out what the screens ask.
//! Network and disk work arrive with plan task A5; until then only view
//! changes (look, page) take effect.

use eframe::egui;

use crate::{
    model::{Action, Model},
    skin::{self, Skin},
    view,
};

pub fn run() -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("DiscVault")
            .with_inner_size([1040.0, 680.0])
            .with_min_inner_size([760.0, 520.0]),
        ..Default::default()
    };
    eframe::run_native(
        "DiscVault",
        options,
        Box::new(|cc| {
            // Fonts set during a frame only arrive in the next one, and the first
            // frame already draws with the look's named families: set them now.
            let window = Window::new();
            skin::apply(&cc.egui_ctx, window.model.prefs.skin);
            Ok(Box::new(Window {
                applied: Some(window.model.prefs.skin),
                ..window
            }))
        }),
    )
}

struct Window {
    model: Model,
    /// The look the context currently has; fonts are only rebuilt when it changes.
    /// Both looks name the same font families, so a switch is safe mid-frame.
    applied: Option<Skin>,
}

impl Window {
    fn new() -> Self {
        let mut model = Model::new();
        model.prefs.reduce_motion = !windows_animates();
        Self { model, applied: None }
    }

    fn handle(&mut self, action: Action) {
        match action {
            Action::SetSkin(skin) => self.model.prefs.skin = skin,
            Action::SetReduceMotion(on) => self.model.prefs.reduce_motion = on,
            _ => {}
        }
    }
}

impl eframe::App for Window {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        if self.applied != Some(self.model.prefs.skin) {
            skin::apply(ui.ctx(), self.model.prefs.skin);
            self.applied = Some(self.model.prefs.skin);
        }
        for action in view::draw(ui, &mut self.model) {
            self.handle(action);
        }
    }
}

/// Windows' own "Animation effects" switch (Settings, Accessibility, Visual
/// effects). Reduce motion starts out the other way round from it.
#[cfg(windows)]
fn windows_animates() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION};
    let mut on: i32 = 1;
    // SAFETY: SPI_GETCLIENTAREAANIMATION writes one BOOL to the pointer given.
    let ok = unsafe { SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, (&raw mut on).cast(), 0) };
    ok == 0 || on != 0
}

#[cfg(not(windows))]
fn windows_animates() -> bool {
    true
}
