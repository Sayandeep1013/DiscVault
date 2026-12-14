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
    eframe::run_native("DiscVault", options, Box::new(|_cc| Ok(Box::new(Window::new()))))
}

struct Window {
    model: Model,
    /// The look the context currently has; fonts are only rebuilt when it changes.
    applied: Option<Skin>,
}

impl Window {
    fn new() -> Self {
        Self {
            model: Model::new(),
            applied: None,
        }
    }

    fn handle(&mut self, action: Action) {
        if let Action::SetSkin(skin) = action {
            self.model.prefs.skin = skin;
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
