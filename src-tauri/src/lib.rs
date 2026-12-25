// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! pwshCommander's app: the window, its commands and the Windows integration (see CLAUDE.md, Architecture).
pub mod agent;
pub mod applog;
pub mod device;
pub mod drop_target;
pub mod files;
pub mod guard;
pub mod licence;
pub mod media;
pub mod permissions;
pub mod pipe;
pub mod pty;
pub mod search;
pub mod session;
pub mod sessions;
pub mod shell;
pub mod updater;
pub mod viewer;
pub mod webview2;

use applog::Level;
use tauri::Manager;

/// The taskbar identity, Electron's `app.setAppUserModelId` and tauri.conf.json's `identifier` (which the
/// installer puts on the shortcuts): the window groups with existing shortcuts and pins.
pub const APP_USER_MODEL_ID: &str = "ch.zemires.pwshcommander";

/// electron-updater's download folder under %LOCALAPPDATA% (`<package.json name>-updater`).
const ELECTRON_UPDATER_CACHE: &str = "zemires-pwshcommander-updater";

/// Sets the process's AppUserModelID; it has to happen before the first window exists.
fn set_app_user_model_id() {
    let id = windows::core::HSTRING::from(APP_USER_MODEL_ID);
    // SAFETY: a valid null-terminated wide string that outlives the call.
    if let Err(e) = unsafe { windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(&id) } {
        eprintln!("AppUserModelID: {e}");
    }
}

pub fn run() {
    // The search helper is this exe too, without the app's log, window and WebView2 (search/worker.rs).
    if std::env::args_os().nth(1).is_some_and(|a| a == search::worker::SWITCH) {
        return search::worker::run();
    }
    applog::start(applog::dir());
    applog::set_level(Level::parse(files::Files::from_env().config_raw().get("logLevel")), false);
    set_app_user_model_id();
    if !webview2::available() {
        std::process::exit(1);
    }
    tauri::Builder::default()
        .manage(sessions::Sessions::default())
        .manage(files::Files::from_env())
        .manage(drop_target::DropShares::default())
        .manage(updater::AppUpdater::default())
        .manage(viewer::Viewers::default())
        .manage(agent::secrets::Secrets::new(files::Files::from_env().dir))
        .manage(agent::http::AgentHttp::default())
        .manage(agent::copilot::Copilot::from_env())
        .manage(agent::explain_cache::ExplainCache::from_env())
        .manage(search::host::SearchHost::from_env())
        // Used from Rust commands only (shell.rs): the page has no permissions for them.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            applog::app_start(&app.package_info().version.to_string());
            // electron-updater's cache from the Electron build, which held the installer that replaced it (so
            // the installer could not remove it). Nothing of this build is kept there.
            std::thread::spawn(|| {
                if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                    let cache = std::path::Path::new(&local).join(ELECTRON_UPDATER_CACHE);
                    if cache.is_dir()
                        && let Err(e) = std::fs::remove_dir_all(&cache)
                    {
                        eprintln!("{}: {e}", cache.display());
                    }
                }
            });
            // GitHub retired GitHub Models, and its provider and sign-in are gone: drop the GitHub tokens it stored.
            if let Err(e) = app.state::<agent::secrets::Secrets>().drop_github_sign_ins() {
                eprintln!("secrets: could not remove the GitHub sign-in tokens: {e}");
                applog::log(Level::Warn, "startup_failed", vec![("step", "github-tokens".into())]);
            }
            updater::AppUpdater::start(app.handle());
            if let Some(w) = app.get_webview_window("main") {
                // As a number: a handle is not Send.
                let window = w.hwnd()?.0 as isize;
                let handle = app.handle().clone();
                w.with_webview(move |wv| {
                    let window = windows::Win32::Foundation::HWND(window as *mut std::ffi::c_void);
                    if let Err(e) = permissions::allow_local_fonts(wv.controller()) {
                        eprintln!("permissions: {e}");
                        applog::log(Level::Warn, "startup_failed", vec![("step", "local-fonts".into())]);
                    }
                    // Drops come to our own target, not WebView2's (#88).
                    if let Err(e) = drop_target::install(&handle, wv.controller(), window) {
                        eprintln!("drop target: {e}");
                        applog::log(Level::Warn, "startup_failed", vec![("step", "drop-target".into())]);
                    }
                })?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let label = window.label();
                if label == "main" {
                    viewer::close_all(window.app_handle());
                } else {
                    window.state::<viewer::Viewers>().remove(label);
                }
            }
        })
        .register_asynchronous_uri_scheme_protocol(media::SCHEME, |_ctx, req, responder| {
            std::thread::spawn(move || {
                let res = media::respond(&req);
                if res.status().as_u16() >= 400 {
                    applog::log(Level::Warn, "media_failed", vec![("status", res.status().as_u16().into())]);
                }
                responder.respond(res)
            });
        })
        .invoke_handler(tauri::generate_handler![
            applog::log_event,
            shell::set_title,
            shell::window_control,
            drop_target::drop_share,
            drop_target::drop_finish,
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
            licence::licence_status,
            licence::licence_register,
            licence::licence_remove,
            device::device_join,
            shell::clipboard_read_text,
            shell::clipboard_write_text,
            files::config_raw,
            files::save_config_raw,
            files::last_paths_raw,
            files::save_last_paths,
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
            agent::explain_cache::explain_cache_get,
            agent::explain_cache::explain_cache_put,
            agent::explain_cache::explain_cache_clear,
            agent::open_agent_scripts,
            agent::open_agent_script_index,
            agent::http::agent_http,
            agent::http::agent_http_abort,
            agent::copilot::agent_copilot_status,
            agent::copilot::agent_copilot_runtime_install,
            agent::copilot::agent_copilot_runtime_cancel,
            agent::copilot::agent_copilot_runtime_remove,
            agent::copilot::agent_copilot_sign_in,
            agent::copilot::agent_copilot_sign_in_cancel,
            agent::copilot::agent_copilot_sign_out,
            agent::copilot::agent_copilot_models,
            agent::copilot::agent_copilot_turn,
            agent::copilot::agent_copilot_tool_result,
            agent::copilot::agent_copilot_abort,
            agent::copilot::agent_copilot_reset,
            viewer::viewer_open,
            viewer::viewer_content,
            viewer::viewer_request,
            viewer::viewer_open_link,
            viewer::viewer_close,
            viewer::viewer_ask_more,
            viewer::viewer_ask_more_subscribe,
            search::search_place,
            search::search_query,
            search::search_release,
            search::search_opened,
            search::search_history_clear,
        ])
        .build(tauri::generate_context!())
        .expect("pwshCommander could not start")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                applog::log(Level::Info, "app_exit", vec![]);
                applog::flush();
                // A downloaded update installs on quit (it ends the sessions and waits for them first).
                updater::AppUpdater::install_on_exit(app);
                app.state::<sessions::Sessions>().dispose_all();
                // GitHub Copilot's runtime is a child process; its conversation transcripts go with it.
                app.state::<agent::copilot::Copilot>().shutdown();
                app.state::<search::host::SearchHost>().shutdown();
                applog::flush();
            }
        });
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    fn conf() -> serde_json::Value {
        serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json")
    }

    #[test]
    fn app_user_model_id_is_the_identifier() {
        assert_eq!(conf()["identifier"], super::APP_USER_MODEL_ID);
    }

    /// Users see these: the exe, the install folder, the Apps entry, the shortcuts, the update URL.
    #[test]
    fn user_visible_names_do_not_say_tauri() {
        let c = conf();
        let b = &c["bundle"];
        let names = [
            &c["productName"],
            &c["mainBinaryName"],
            &c["identifier"],
            &c["app"]["windows"][0]["title"],
            &b["publisher"],
            &b["copyright"],
            &b["shortDescription"],
            &b["longDescription"],
            &c["plugins"]["updater"]["endpoints"],
        ];
        for n in names {
            assert!(!n.is_null(), "a name is missing from tauri.conf.json");
            assert!(!n.to_string().to_lowercase().contains("tauri"), "{n} names Tauri");
        }
        assert_eq!(c["productName"], "pwshCommander");
        assert_eq!(c["mainBinaryName"], "pwshCommander");
    }

    /// The installer hooks name the product before Tauri defines PRODUCTNAME.
    #[test]
    fn installer_hooks_know_the_product_name() {
        let hooks = include_str!("../nsis/hooks.nsh");
        let line = format!("!define PC_PRODUCT {}", conf()["productName"]);
        assert!(hooks.lines().any(|l| l.trim() == line), "hooks.nsh lacks `{line}`");
    }

    fn names_between<'a>(text: &'a str, start: &str, end: &str) -> Vec<&'a str> {
        let from = text.find(start).expect("start") + start.len();
        let body = &text[from..from + text[from..].find(end).expect("end")];
        body.split(',').map(|x| x.trim().trim_matches('"')).filter(|x| !x.is_empty()).map(|x| x.rsplit("::").next().unwrap()).collect()
    }

    fn allowed(capability: &str) -> BTreeSet<String> {
        let v: serde_json::Value = serde_json::from_str(capability).unwrap();
        v["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.as_str()?.strip_prefix("allow-").map(|c| c.replace('-', "_")))
            .collect()
    }

    /// Every command registered is declared in build.rs (else the ACL refuses it) and allowed to some window;
    /// a viewer window gets only its own few.
    #[test]
    fn commands_are_declared_and_allowed() {
        let handlers = names_between(include_str!("lib.rs"), "generate_handler![", "]");
        let declared = names_between(include_str!("../build.rs"), "COMMANDS: &[&str] = &[", "];");
        assert_eq!(handlers, declared, "build.rs COMMANDS must equal generate_handler!");
        let main = allowed(include_str!("../capabilities/main.json"));
        let viewer = allowed(include_str!("../capabilities/viewer.json"));
        for c in &handlers {
            assert!(main.contains(*c) || viewer.contains(*c), "{c} is allowed to no window");
        }
        let expected: BTreeSet<String> = ["log_event", "set_title", "clipboard_write_text", "viewer_content", "viewer_request", "viewer_open_link", "viewer_close", "viewer_ask_more", "open_url"]
            .map(String::from)
            .into();
        assert_eq!(viewer, expected);
        assert!(!main.contains("viewer_content") && main.contains("viewer_open"));
    }
}