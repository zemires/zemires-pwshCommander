// pwshCommander on Tauri 2: prototype (docs/design/plans/2026-12-16-tauri-prototype.md).
// No console window in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    pwshcommander::run();
}
