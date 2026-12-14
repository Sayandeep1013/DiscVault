#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")] // no console window in release

fn main() -> eframe::Result {
    discvault::run()
}
