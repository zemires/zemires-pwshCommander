// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The app's commands are declared here, so each one gets a permission (allow-<name>) and a window may call
// only those its capability lists: capabilities/main.json for the app window, capabilities/viewer.json for
// F3 viewer windows (src/viewer.rs). A command missing here is refused at run time; lib.rs's test keeps this
// list equal to generate_handler!.
const COMMANDS: &[&str] = &[
    "log_event",
    "set_title",
    "window_control",
    "drop_share",
    "drop_finish",
    "update_state",
    "update_check",
    "update_subscribe",
    "update_download",
    "update_install",
    "icons",
    "shell_menu",
    "start_drag",
    "browse_path",
    "open_url",
    "open_user_path",
    "open_notices",
    "about",
    "licence_status",
    "licence_register",
    "licence_remove",
    "device_join",
    "clipboard_read_text",
    "clipboard_write_text",
    "config_raw",
    "save_config_raw",
    "last_paths_raw",
    "save_last_paths",
    "start",
    "session_new",
    "session_close",
    "session_activate",
    "pty_write",
    "pty_resize",
    "bridge_request",
    "set_selection",
    "overwrite_answer",
    "dialog_request",
    "agent_instructions",
    "agent_instructions_path",
    "open_agent_instructions",
    "agent_set_secret",
    "agent_secret_status",
    "agent_has_key",
    "agent_scripts_index",
    "agent_script_save",
    "agent_script_info",
    "explain_cache_get",
    "explain_cache_put",
    "explain_cache_clear",
    "open_agent_scripts",
    "open_agent_script_index",
    "agent_http",
    "agent_http_abort",
    "agent_copilot_status",
    "agent_copilot_runtime_install",
    "agent_copilot_runtime_cancel",
    "agent_copilot_runtime_remove",
    "agent_copilot_sign_in",
    "agent_copilot_sign_in_cancel",
    "agent_copilot_sign_out",
    "agent_copilot_models",
    "agent_copilot_turn",
    "agent_copilot_tool_result",
    "agent_copilot_abort",
    "agent_copilot_reset",
    "viewer_open",
    "viewer_content",
    "viewer_request",
    "viewer_close",
    "viewer_ask_more",
    "viewer_ask_more_subscribe",
];

fn main() {
    // The build's date for the licence's "updates until" (licence.rs): release.yml sets it; local builds leave it empty.
    println!("cargo:rerun-if-env-changed=PWSHCMD_BUILD_DATE");
    println!("cargo:rustc-env=PWSHCMD_BUILD_DATE={}", std::env::var("PWSHCMD_BUILD_DATE").unwrap_or_default());
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("tauri-build failed");
}
