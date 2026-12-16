//! pwshCommander's Tauri core (prototype, docs/design/plans/2026-12-16-tauri-prototype.md).
pub mod files;
pub mod media;
pub mod permissions;
pub mod pipe;
pub mod pty;
pub mod session;
pub mod sessions;
pub mod shell;

use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .manage(sessions::Sessions::default())
        .manage(files::Files::from_env())
        // Used from Rust commands only (shell.rs): the page has no permissions for them.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            if let Some(w) = app.get_webview_window("main") {
                w.with_webview(|wv| {
                    if let Err(e) = permissions::allow_local_fonts(wv.controller()) {
                        eprintln!("permissions: {e}");
                    }
                })?;
            }
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(media::SCHEME, |_ctx, req, responder| {
            std::thread::spawn(move || responder.respond(media::respond(&req)));
        })
        .invoke_handler(tauri::generate_handler![
            shell::shift_down,
            shell::set_title,
            shell::icons,
            shell::shell_menu,
            shell::start_drag,
            shell::browse_path,
            shell::open_url,
            shell::open_user_path,
            shell::open_notices,
            shell::about,
            shell::clipboard_read_text,
            shell::clipboard_write_text,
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
