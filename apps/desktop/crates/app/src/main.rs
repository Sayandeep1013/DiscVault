//! DiscVault desktop app. Screens come in plan tasks A1-A8; this is the shell.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")] // no console window in release

use eframe::egui;

fn main() -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("DiscVault")
            .with_inner_size([1040.0, 680.0])
            .with_min_inner_size([720.0, 480.0]),
        ..Default::default()
    };
    eframe::run_native("DiscVault", options, Box::new(|_cc| Ok(Box::<Shell>::default())))
}

#[derive(Default)]
struct Shell;

impl eframe::App for Shell {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default().show(ui, |ui| {
            ui.heading("DiscVault");
            ui.label(format!("Pieces are {} MiB.", vault_core::PIECE_SIZE / (1024 * 1024)));
        });
    }
}
