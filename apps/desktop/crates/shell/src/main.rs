#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")] // no console window in release

//! `DiscVault.exe`: the released app (0.2 on), installed and updated by Velopack.

fn main() {
    discvault_shell::run(discvault_shell::Edition::Release);
}
