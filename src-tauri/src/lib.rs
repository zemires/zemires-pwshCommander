//! pwshCommander's Tauri core (prototype, docs/design/plans/2026-12-16-tauri-prototype.md).
pub mod agent;
pub mod drop_files;
pub mod drop_paths;
pub mod files;
pub mod media;
pub mod permissions;
pub mod pipe;
pub mod pty;
pub mod session;
pub mod sessions;
pub mod shell;
pub mod updater;

use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .manage(sessions::Sessions::default())
        .manage(files::Files::from_env())
        .manage(drop_files::DropFiles::from_env())
        .manage(updater::AppUpdater::default())
        .manage(agent::secrets::Secrets::new(files::Files::from_env().dir))
        .manage(agent::http::AgentHttp::default())
        // Used from Rust commands only (shell.rs): the page has no permissions for them.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // Temp folders of earlier drops, older than a day.
            std::thread::spawn(|| drop_files::DropFiles::from_env().sweep());
            // GitHub retired GitHub Models, and its provider and sign-in are gone: drop the GitHub tokens it stored.
            if let Err(e) = app.state::<agent::secrets::Secrets>().drop_github_sign_ins() {
                eprintln!("secrets: could not remove the GitHub sign-in tokens: {e}");
            }
            updater::AppUpdater::start(app.handle());
            if let Some(w) = app.get_webview_window("main") {
                w.with_webview(|wv| {
                    if let Err(e) = permissions::allow_local_fonts(wv.controller()) {
                        eprintln!("permissions: {e}");
                    }
                    if let Err(e) = drop_paths::answer_paths(wv.controller()) {
                        eprintln!("drop paths: {e}");
                    }
                })?;
            }
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(media::SCHEME, |_ctx, req, responder| {
            std::thread::spawn(move || responder.respond(media::respond(&req)));
        })
        .invoke_handler(tauri::generate_handler![
            shell::set_title,
            drop_files::drop_start,
            drop_files::drop_write,
            drop_files::drop_end,
            updater::update_state,
            updater::update_check,
            updater::update_subscribe,
            updater::update_download,
            updater::update_install,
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
            agent::agent_instructions,
            agent::agent_instructions_path,
            agent::open_agent_instructions,
            agent::agent_set_secret,
            agent::agent_secret_status,
            agent::agent_has_key,
            agent::agent_scripts_index,
            agent::agent_script_save,
            agent::agent_script_info,
            agent::open_agent_scripts,
            agent::open_agent_script_index,
            agent::http::agent_http,
            agent::http::agent_http_abort,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // A downloaded update installs on quit (it ends the sessions and waits for them first).
                updater::AppUpdater::install_on_exit(app);
                app.state::<sessions::Sessions>().dispose_all();
            }
        });
}
