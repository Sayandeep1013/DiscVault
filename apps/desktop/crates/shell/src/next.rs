#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")] // no console window in release

//! `DiscVaultNext.exe`: CI's preview, as its own profile `next`, so it can run
//! next to an installed DiscVault without touching its data or sign-in.

fn main() {
    discvault_shell::run(discvault_shell::Edition::Preview);
}
