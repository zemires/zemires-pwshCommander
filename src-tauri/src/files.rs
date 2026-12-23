// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The user's files in %APPDATA%\pwshCommander (formerly src/main/configFiles.ts in the Electron build): config.json, session.json and the
//! user's keys.ps1. What the page may write into config.json is checked here (guard::config_patch), and the
//! user's keys.ps1 is created here (ensure_keys), never from text the page sends: it runs in every session.
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use serde_json::{Map, Value};
use tauri::State;

use crate::applog::{self, Val};
use crate::guard;

/// USER_KEYS_TEMPLATE, read from src/shared/keysfile.ts itself so the two builds write the same file. A
/// template literal's line ends are LF whatever the file's (a Windows checkout has CRLF).
static USER_KEYS_TEMPLATE: LazyLock<String> = LazyLock::new(|| {
    let src = include_str!("../../src/shared/keysfile.ts");
    let start = src.find("USER_KEYS_TEMPLATE = `").expect("USER_KEYS_TEMPLATE") + "USER_KEYS_TEMPLATE = `".len();
    src[start..start + src[start..].find('`').expect("end of USER_KEYS_TEMPLATE")].replace("\r\n", "\n")
});

/// PowerShell's single-quoted literal, doubling typographic single quotes too (keysfile.ts `quote`).
fn quote(s: &str) -> String {
    let mut out = String::from("'");
    for c in s.chars() {
        if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            out.push(c);
        }
        out.push(c);
    }
    out.push('\'');
    out
}

/// Whether a keys.ps1 is a full copy of the default, as versions before the overlay created it (isOldFullCopy).
fn is_old_full_copy(text: &str) -> bool {
    text.to_lowercase().contains("copied from the app's default on first start")
}

/// A new user keys.ps1 (buildUserKeys): the template, plus legacy config.json `keys` (chord → action,
/// "cmd:<name>" for commands, "" to unbind) and `commands`.
fn build_user_keys(legacy: &Map<String, Value>) -> String {
    let template = USER_KEYS_TEMPLATE.as_str();
    let mut extra: Vec<String> = Vec::new();
    for c in legacy.get("commands").and_then(Value::as_array).into_iter().flatten() {
        let (Some(name), Some(script)) = (c["name"].as_str(), c["script"].as_str()) else { continue };
        // The default keys.ps1 already defines zip; a legacy copy of it would replace it with an old one.
        if name == "zip" {
            continue;
        }
        let mut line = format!("Add-PcCommand {}", quote(name));
        if let Some(t) = c["title"].as_str().filter(|t| !t.is_empty()) {
            line += &format!(" -Title {}", quote(t));
        }
        if c["kind"] == "silent" {
            line += " -Silent";
        }
        if c["terminal"] == true {
            line += " -Terminal";
        }
        extra.push(format!("{line} {{\n    {script}\n}}"));
    }
    for (chord, action) in legacy.get("keys").and_then(Value::as_object).into_iter().flatten() {
        let Some(action) = action.as_str() else { continue };
        if action.is_empty() {
            extra.push(format!("Remove-PcKey {}", quote(chord)));
            continue;
        }
        extra.push(format!("Set-PcKey {} {}", quote(chord), quote(action.strip_prefix("cmd:").unwrap_or(action))));
    }
    if extra.is_empty() {
        return template.to_string();
    }
    format!("{template}\n# ---------------------------------------------------------------- from config.json\n{}\n", extra.join("\n"))
}

/// Writes `<file>.tmp`, then renames it over the file, so a crash or a full disk never leaves a half-written
/// file. If the rename is refused (an editor or a virus scanner holding the file), it writes in place.
pub fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, text)?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) if refused(&e) => {
            let _ = std::fs::remove_file(&tmp);
            std::fs::write(path, text)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// EPERM / EACCES / EBUSY in Node's terms: access denied (5) or a sharing violation (32).
fn refused(e: &io::Error) -> bool {
    e.kind() == io::ErrorKind::PermissionDenied || matches!(e.raw_os_error(), Some(5 | 32))
}

/// A JSON object from the file, `{}` if it is missing, invalid or not an object.
/// `file` names it in the log.
fn read_object(path: &Path, file: &'static str) -> Map<String, Value> {
    match read_json(path, file) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

/// The file's JSON, None if it is missing or invalid; anything but a missing file is logged.
fn read_json(path: &Path, file: &'static str) -> Option<Value> {
    let (value, problem) = match std::fs::read_to_string(path) {
        Ok(t) => match serde_json::from_str::<Value>(t.trim_start_matches('\u{feff}')) {
            Ok(v) => (Some(v), None),
            Err(e) => (None, Some(vec![("error", Val::from("InvalidJson")), ("line", e.line().into()), ("column", e.column().into())])),
        },
        Err(e) if e.kind() == io::ErrorKind::NotFound => (None, None),
        Err(e) => (None, Some(applog::io_error(&e))),
    };
    applog::file_read(file, problem);
    value
}

/// Passes on a write's result, logging a failure.
fn saved<T>(file: &'static str, r: io::Result<T>) -> io::Result<T> {
    r.inspect_err(|e| applog::file_not_saved(file, e))
}

pub struct Files {
    pub dir: PathBuf,
    /// Where an old full copy of the default keys.ps1 was moved; told once, in the next session's terminal.
    keys_migrated: Mutex<Option<String>>,
}

impl Files {
    pub fn new(dir: PathBuf) -> Self {
        Files { dir, keys_migrated: Mutex::new(None) }
    }

    /// %APPDATA%\pwshCommander, from the `APPDATA` variable (the folder the Electron build used too).
    pub fn from_env() -> Self {
        let appdata = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_default();
        Files::new(appdata.join("pwshCommander"))
    }

    pub fn config_path(&self) -> PathBuf {
        self.dir.join("config.json")
    }
    pub fn session_path(&self) -> PathBuf {
        self.dir.join("session.json")
    }
    pub fn keys_path(&self) -> PathBuf {
        self.dir.join("keys.ps1")
    }
    pub fn plugins_dir(&self) -> PathBuf {
        self.dir.join("plugins")
    }

    /// The user's Markdown describers for the explain viewer (#174).
    pub fn describers_dir(&self) -> PathBuf {
        self.dir.join("describers")
    }

    pub fn config_raw(&self) -> Map<String, Value> {
        read_object(&self.config_path(), "config.json")
    }

    /// Patches config.json with the checked patch (guard::config_patch), keeping whatever else the user has in
    /// the file (in its order). Returns the file's new content.
    pub fn save_config_raw(&self, patch: &Map<String, Value>) -> Result<Map<String, Value>, String> {
        let patch = applog::checked("save_config_raw", guard::config_patch(patch))?;
        let mut next = self.config_raw();
        next.extend(patch);
        next.shift_remove("fontSize"); // superseded by terminalFontSize
        let text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        saved("config.json", write_atomic(&self.config_path(), &text)).map_err(err)?;
        Ok(next)
    }

    /// config.json, written with the defaults when missing (ensureConfigFile), to open in an editor.
    pub fn ensure_config(&self) -> io::Result<PathBuf> {
        let p = self.config_path();
        if !p.exists() {
            saved("config.json", write_atomic(&p, &serde_json::to_string_pretty(guard::default_config())?))?;
        }
        Ok(p)
    }

    /// session.json, or null when missing or invalid (the shim parses it).
    pub fn last_paths_raw(&self) -> Value {
        read_json(&self.session_path(), "session.json").unwrap_or(Value::Null)
    }

    pub fn save_last_paths(&self, value: &Value) -> io::Result<()> {
        saved("session.json", write_atomic(&self.session_path(), &serde_json::to_string_pretty(value)?))
    }

    /// config.json's `disabledPlugins` (strings only), for PWSHCMD_DISABLED_PLUGINS.
    pub fn disabled_plugins(&self) -> Vec<String> {
        match self.config_raw().get("disabledPlugins") {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
            _ => Vec::new(),
        }
    }

    /// The user's keys.ps1 before a session starts or the file is opened (ensureKeysFile): created from the
    /// template plus legacy config.json keys; a full copy of the default, as earlier versions made, is moved
    /// to keys.ps1.bak (or .bak-2, -3 …), replaced by the template, and reported once by the next session.
    /// A file of the user's own is left alone. Errors are logged: the session starts without it.
    pub fn ensure_keys(&self) -> PathBuf {
        let path = self.keys_path();
        let result = (|| -> io::Result<()> {
            match std::fs::read_to_string(&path) {
                Ok(text) if !is_old_full_copy(&text) => Ok(()),
                Ok(_) => {
                    let base = path.display().to_string();
                    let mut bak = format!("{base}.bak");
                    let mut n = 2;
                    while Path::new(&bak).exists() {
                        bak = format!("{base}.bak-{n}");
                        n += 1;
                    }
                    std::fs::rename(&path, &bak)?;
                    write_atomic(&path, &build_user_keys(&Map::new()))?;
                    *self.keys_migrated.lock().unwrap() = Some(bak);
                    Ok(())
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => write_atomic(&path, &build_user_keys(&self.config_raw())),
                // Not UTF-8: not a file this app wrote.
                Err(e) if e.kind() == io::ErrorKind::InvalidData => Ok(()),
                Err(e) => Err(e),
            }
        })();
        if let Err(e) = result {
            eprintln!("Could not create keys.ps1: {e}");
            applog::file_not_saved("keys.ps1", &e);
        }
        path
    }

    pub fn take_keys_migrated(&self) -> Option<String> {
        self.keys_migrated.lock().unwrap().take()
    }
}

fn err(e: io::Error) -> String {
    e.to_string()
}

#[tauri::command]
pub fn config_raw(files: State<'_, Files>) -> Map<String, Value> {
    files.config_raw()
}

#[tauri::command]
pub fn save_config_raw(files: State<'_, Files>, patch: Map<String, Value>) -> Result<Map<String, Value>, String> {
    let next = files.save_config_raw(&patch)?;
    applog::set_level(applog::Level::parse(next.get("logLevel")), true);
    Ok(next)
}

#[tauri::command]
pub fn last_paths_raw(files: State<'_, Files>) -> Value {
    files.last_paths_raw()
}

#[tauri::command]
pub fn save_last_paths(files: State<'_, Files>, value: Value) -> Result<(), String> {
    if !value.is_object() {
        return Err("session state must be an object".into());
    }
    files.save_last_paths(&value).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::windows::fs::OpenOptionsExt;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pwshcmd-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn write_atomic_replaces_and_leaves_no_tmp() {
        let d = temp_dir("atomic");
        let f = d.join("a.json");
        write_atomic(&f, "one").unwrap();
        write_atomic(&f, "two").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "two");
        assert!(!d.join("a.json.tmp").exists());
    }

    #[test]
    fn write_atomic_writes_in_place_when_the_rename_is_refused() {
        let d = temp_dir("locked");
        let f = d.join("a.json");
        std::fs::write(&f, "old").unwrap();
        // Shared for reading and writing, not for delete: as an editor holds a file. The rename fails.
        let _held = std::fs::OpenOptions::new().read(true).share_mode(1 | 2).open(&f).unwrap();
        let other = d.join("b.json");
        std::fs::write(&other, "x").unwrap();
        assert!(refused(&std::fs::rename(&other, &f).unwrap_err()), "the lock must refuse a rename");
        write_atomic(&f, "new").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "new");
        assert!(!d.join("a.json.tmp").exists());
    }

    #[test]
    fn save_config_keeps_the_users_keys_in_order_and_drops_font_size() {
        let files = Files::new(temp_dir("config"));
        std::fs::write(files.config_path(), r#"{"zeta":1,"fontSize":12,"alpha":{"x":1},"showHidden":false}"#).unwrap();
        let mut patch = Map::new();
        patch.insert("listFontSize".into(), json!(14));
        patch.insert("showHidden".into(), json!(true));
        // Not a setting: the page may not write it, even though the user's file has it.
        patch.insert("zeta".into(), json!(2));
        files.save_config_raw(&patch).unwrap();
        let text = std::fs::read_to_string(files.config_path()).unwrap();
        assert_eq!(text, "{\n  \"zeta\": 1,\n  \"alpha\": {\n    \"x\": 1\n  },\n  \"showHidden\": true,\n  \"listFontSize\": 14\n}");
    }

    #[test]
    fn save_config_refuses_a_setting_of_the_wrong_type_and_writes_nothing() {
        let files = Files::new(temp_dir("config-bad"));
        std::fs::write(files.config_path(), r#"{"editor":"code {path}"}"#).unwrap();
        let mut patch = Map::new();
        patch.insert("editor".into(), json!(["calc.exe"]));
        assert!(files.save_config_raw(&patch).is_err());
        assert_eq!(std::fs::read_to_string(files.config_path()).unwrap(), r#"{"editor":"code {path}"}"#);
    }

    #[test]
    fn a_missing_config_is_written_with_the_defaults_and_an_existing_one_kept() {
        let files = Files::new(temp_dir("config-new"));
        let p = files.ensure_config().unwrap();
        let written: Map<String, Value> = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
        assert_eq!(&written, guard::default_config());
        std::fs::write(&p, "{}").unwrap();
        files.ensure_config().unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{}");
    }

    #[test]
    fn a_missing_or_broken_config_reads_as_empty() {
        let files = Files::new(temp_dir("broken"));
        assert!(files.config_raw().is_empty());
        std::fs::write(files.config_path(), "{not json").unwrap();
        assert!(files.config_raw().is_empty());
        assert_eq!(files.last_paths_raw(), Value::Null);
    }

    #[test]
    fn disabled_plugins_are_the_strings_of_the_array() {
        let files = Files::new(temp_dir("plugins"));
        std::fs::write(files.config_path(), r#"{"disabledPlugins":["Azure",3,"X"]}"#).unwrap();
        assert_eq!(files.disabled_plugins(), vec!["Azure".to_string(), "X".to_string()]);
    }

    const OLD_COPY: &str = "# pwshCommander keys, copied from the app's default on first start\nSet-PcKey F5 copy\n";

    #[test]
    fn the_template_is_keysfile_ts_text() {
        let t = USER_KEYS_TEMPLATE.as_str();
        assert!(t.starts_with("# pwshCommander: your key mappings and item context menu.\n"), "{t}");
        assert!(t.ends_with("-Title 'Explain this folder'\n"), "{t}");
        // Taken as it is: no escapes or substitutions may be in the TypeScript literal.
        assert!(!t.contains('\\') && !t.contains("${"));
    }

    #[test]
    fn a_new_keys_file_carries_legacy_config_keys_and_commands_over() {
        let files = Files::new(temp_dir("keys-new"));
        std::fs::write(
            files.config_path(),
            r#"{"keys":{"F2":"rename","Ctrl+U":"","F9":"cmd:hash","F10":3},
                "commands":[{"name":"hash","title":"Ha’sh","script":"Get-FileHash $selPaths","kind":"silent","terminal":true},
                            {"name":"zip","script":"old"},{"name":"bad"}]}"#,
        )
        .unwrap();
        let p = files.ensure_keys();
        let text = std::fs::read_to_string(&p).unwrap();
        let tail = "\n# ---------------------------------------------------------------- from config.json\n\
            Add-PcCommand 'hash' -Title 'Ha’’sh' -Silent -Terminal {\n    Get-FileHash $selPaths\n}\n\
            Set-PcKey 'F2' 'rename'\nRemove-PcKey 'Ctrl+U'\nSet-PcKey 'F9' 'hash'\n";
        assert_eq!(text, format!("{}{tail}", USER_KEYS_TEMPLATE.as_str()));
        assert_eq!(files.take_keys_migrated(), None);
    }

    #[test]
    fn an_old_full_copy_is_moved_aside_and_reported_once_and_a_users_file_is_kept() {
        let files = Files::new(temp_dir("keys-old"));
        std::fs::write(files.keys_path(), OLD_COPY).unwrap();
        std::fs::write(files.dir.join("keys.ps1.bak"), "older").unwrap();
        files.ensure_keys();
        let bak = files.take_keys_migrated().unwrap();
        assert!(bak.ends_with("keys.ps1.bak-2"), "{bak}");
        assert_eq!(std::fs::read_to_string(&bak).unwrap(), OLD_COPY);
        assert_eq!(std::fs::read_to_string(files.keys_path()).unwrap(), *USER_KEYS_TEMPLATE);
        assert_eq!(files.take_keys_migrated(), None);

        std::fs::write(files.keys_path(), "Set-PcKey F2 rename\n").unwrap();
        files.ensure_keys();
        assert_eq!(std::fs::read_to_string(files.keys_path()).unwrap(), "Set-PcKey F2 rename\n");
        assert_eq!(files.take_keys_migrated(), None);
    }
}
