// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The agent's Rust side. The conversation, providers and system prompt run in the
//! page (src/renderer/src/agent, through platform/agent.ts); here are only what must not be in the page or
//! needs the disk: keys (secrets.rs), HTTP with the key put in (http.rs), the script library (scripts.rs) and
//! the instruction files. GitHub Copilot, whose runtime runs the tool loop itself, is in copilot/.
pub mod copilot;
pub mod explain_cache;
pub mod http;
pub mod scripts;
pub mod secrets;

use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::files::{Files, write_atomic};
use crate::sessions::plain_path;
use scripts::{ScriptLibrary, scripts_dir, utc_date, valid_script_name};
use secrets::Secrets;

const AGENT_MD_TEMPLATE: &str = "<!--
  Your own instructions for the pwshCommander agent, appended to the shipped ones
  (\"View default instructions\" in Settings → Agent). Write them as plain sentences, for example:

  - Answer in German.
  - My projects live in D:\\src; prefer robocopy for copies over the network.
-->
";

/// ipcGuard's limits.
const MAX_TEXT: usize = 1_000_000;
const MAX_SECRET: usize = 10_000;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn bounded(s: &str, max: usize, what: &str) -> Result<(), String> {
    if s.chars().count() > max {
        Err(format!("{what} is too long"))
    } else {
        Ok(())
    }
}

fn default_instructions(app: &AppHandle) -> std::path::PathBuf {
    plain_path(app.path().resource_dir().unwrap_or_default())
        .join("agent")
        .join("instructions.md")
}

fn library(files: &Files) -> ScriptLibrary {
    let cfg = files.config_raw();
    let configured = cfg
        .get("agent")
        .and_then(|a| a.get("scriptsPath"))
        .and_then(Value::as_str)
        .unwrap_or("");
    ScriptLibrary {
        dir: scripts_dir(configured, &files.dir),
    }
}

fn today() -> String {
    utc_date(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    )
}

#[derive(Serialize)]
pub struct Instructions {
    instructions: String,
    overlay: String,
    /// The explain viewer's system prompt (resources/agent/explain.md).
    explain: String,
}

/// The shipped instructions, the user's agent.md and the explain viewer's explain.md, for the system prompts
/// ("" for a missing file).
#[tauri::command]
pub fn agent_instructions(app: AppHandle, files: State<'_, Files>) -> Instructions {
    let read = |p: std::path::PathBuf| std::fs::read_to_string(p).unwrap_or_default();
    let shipped = default_instructions(&app);
    Instructions {
        explain: read(shipped.with_file_name("explain.md")),
        instructions: read(shipped),
        overlay: read(files.dir.join("agent.md")),
    }
}

#[tauri::command]
pub fn agent_instructions_path(app: AppHandle) -> String {
    default_instructions(&app).display().to_string()
}

/// The user's agent.md, created from the template when missing, in its default program.
#[tauri::command]
pub fn open_agent_instructions(app: AppHandle, files: State<'_, Files>) -> Result<(), String> {
    let p = files.dir.join("agent.md");
    if !p.exists() {
        write_atomic(&p, AGENT_MD_TEMPLATE).map_err(err)?;
    }
    app.opener()
        .open_path(p.display().to_string(), None::<&str>)
        .map_err(err)
}

/// Stores a key ("" deletes it).
#[tauri::command]
pub fn agent_set_secret(
    secrets: State<'_, Secrets>,
    id: String,
    key: String,
) -> Result<(), String> {
    bounded(&key, MAX_SECRET, "Secret")?;
    bounded(&id, 200, "Provider id")?;
    secrets.set(&id, &key)
}

/// Whether a key is stored, for each provider in config.json.
#[tauri::command]
pub fn agent_secret_status(
    secrets: State<'_, Secrets>,
    files: State<'_, Files>,
) -> Map<String, Value> {
    http::provider_ids(&files)
        .into_iter()
        .map(|id| (id.clone(), Value::Bool(secrets.has(&id))))
        .collect()
}

/// Which providers have a key, without the keys: the page's service then sends tokens in their place.
#[tauri::command]
pub fn agent_has_key(secrets: State<'_, Secrets>, id: String) -> bool {
    secrets.has(&id)
}

#[derive(Serialize)]
pub struct ScriptsIndex {
    dir: String,
    index: String,
}

#[tauri::command]
pub fn agent_scripts_index(files: State<'_, Files>) -> ScriptsIndex {
    let lib = library(&files);
    ScriptsIndex {
        dir: lib.dir.display().to_string(),
        index: lib.index(20_000),
    }
}

#[tauri::command]
pub fn agent_script_save(
    files: State<'_, Files>,
    name: String,
    description: String,
    script: String,
) -> Result<String, String> {
    bounded(&description, MAX_TEXT, "Text")?;
    bounded(&script, MAX_TEXT, "Text")?;
    library(&files)
        .save(&name, &description, &script, &today())
        .map(|p| p.display().to_string())
}

#[derive(Serialize)]
pub struct ScriptInfo {
    path: String,
    exists: bool,
    text: Option<String>,
}

#[tauri::command]
pub fn agent_script_info(files: State<'_, Files>, name: String) -> Result<ScriptInfo, String> {
    if !valid_script_name(&name) {
        return Err(format!("Not a valid script name: {name}"));
    }
    let lib = library(&files);
    let text = lib.read(&name);
    Ok(ScriptInfo {
        path: lib.path_of(&name).display().to_string(),
        exists: text.is_some(),
        text,
    })
}

#[tauri::command]
pub fn open_agent_scripts(app: AppHandle, files: State<'_, Files>) -> Result<(), String> {
    let lib = library(&files);
    std::fs::create_dir_all(&lib.dir).map_err(err)?;
    app.opener()
        .open_path(lib.dir.display().to_string(), None::<&str>)
        .map_err(err)
}

#[tauri::command]
pub fn open_agent_script_index(app: AppHandle, files: State<'_, Files>) -> Result<(), String> {
    let p = library(&files).index_path();
    if !p.exists() {
        return Err("No scripts saved yet".into());
    }
    app.opener()
        .open_path(p.display().to_string(), None::<&str>)
        .map_err(err)
}
