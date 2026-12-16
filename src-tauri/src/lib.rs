//! pwshCommander's Tauri core (prototype, docs/design/plans/2026-12-16-tauri-prototype.md).
pub mod files;
pub mod pipe;
pub mod pty;
pub mod session;
pub mod sessions;

use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .manage(sessions::Sessions::default())
        .manage(files::Files::from_env())
        .invoke_handler(tauri::generate_handler![
            files::config_raw,
            files::save_config_raw,
            files::last_paths_raw,
            files::save_last_paths,
            files::keys_read,
            files::keys_write,
            sessions::start,
            sessions::session_new,
            sessions::session_close,
            sessions::session_activate,
            sessions::pty_write,
            sessions::pty_resize,
            sessions::bridge_request,
            sessions::set_selection,
            sessions::overwrite_answer,
            sessions::dialog_request,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<sessions::Sessions>().dispose_all();
            }
        });
}
