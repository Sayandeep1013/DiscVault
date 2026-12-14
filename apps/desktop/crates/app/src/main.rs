#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")] // no console window in release

fn main() -> eframe::Result {
    // First, before any window: Setup and the updater start the exe with their
    // own arguments (install, uninstall, after an update), and a downloaded
    // update is installed here. Both may end or restart this process.
    velopack::VelopackApp::build().run();
    discvault::run()
}
