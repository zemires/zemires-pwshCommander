// pwshCommander on Tauri 2: prototype (docs/design/plans/2026-12-16-tauri-prototype.md).
// No console window in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running the Tauri application");
}
