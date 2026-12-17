// pwshCommander on Tauri 2.
// No console window in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    pwshcommander::run();
}
