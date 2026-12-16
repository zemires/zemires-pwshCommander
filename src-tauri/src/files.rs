//! The user's files in %APPDATA%\pwshCommander (src/main/configFiles.ts): config.json, session.json and the
//! user's keys.ps1. Only file access lives here; what goes into them is decided by the shared TypeScript
//! (mergeConfig, configPatch, parseLastPaths, buildUserKeys) in the shim.
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Map, Value};
use tauri::State;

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
fn read_object(path: &Path) -> Map<String, Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(t.trim_start_matches('\u{feff}')).ok())
        .and_then(|v| match v {
            Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default()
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

    /// %APPDATA%\pwshCommander, as Electron's app.getPath('appData').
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

    pub fn config_raw(&self) -> Map<String, Value> {
        read_object(&self.config_path())
    }

    /// Patches config.json, keeping whatever else the user has in the file (in its order). Returns the file's
    /// new content.
    pub fn save_config_raw(&self, patch: Map<String, Value>) -> io::Result<Map<String, Value>> {
        let mut next = self.config_raw();
        next.extend(patch);
        next.shift_remove("fontSize"); // superseded by terminalFontSize
        write_atomic(&self.config_path(), &serde_json::to_string_pretty(&next)?)?;
        Ok(next)
    }

    /// session.json, or null when missing or invalid (the shim parses it).
    pub fn last_paths_raw(&self) -> Value {
        std::fs::read_to_string(self.session_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
    }

    pub fn save_last_paths(&self, value: &Value) -> io::Result<()> {
        write_atomic(&self.session_path(), &serde_json::to_string_pretty(value)?)
    }

    /// config.json's `disabledPlugins` (strings only), for PWSHCMD_DISABLED_PLUGINS.
    pub fn disabled_plugins(&self) -> Vec<String> {
        match self.config_raw().get("disabledPlugins") {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
            _ => Vec::new(),
        }
    }

    pub fn keys_read(&self) -> Option<String> {
        std::fs::read_to_string(self.keys_path()).ok()
    }

    /// Writes the user's keys.ps1. With `backup`, the existing file is first renamed to keys.ps1.bak (or
    /// .bak-2, -3 …), and that path is returned and kept for the next session to report.
    pub fn keys_write(&self, text: &str, backup: bool) -> io::Result<Option<String>> {
        let path = self.keys_path();
        let mut bak = None;
        if backup && path.exists() {
            let base = path.display().to_string();
            let mut b = format!("{base}.bak");
            let mut n = 2;
            while Path::new(&b).exists() {
                b = format!("{base}.bak-{n}");
                n += 1;
            }
            std::fs::rename(&path, &b)?;
            bak = Some(b);
        }
        write_atomic(&path, text)?;
        if bak.is_some() {
            *self.keys_migrated.lock().unwrap() = bak.clone();
        }
        Ok(bak)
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
    files.save_config_raw(patch).map_err(err)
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

#[tauri::command]
pub fn keys_read(files: State<'_, Files>) -> Option<String> {
    files.keys_read()
}

#[tauri::command]
pub fn keys_write(files: State<'_, Files>, text: String, backup: bool) -> Result<Option<String>, String> {
    files.keys_write(&text, backup).map_err(err)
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
        std::fs::write(files.config_path(), r#"{"zeta":1,"fontSize":12,"alpha":{"x":1}}"#).unwrap();
        let mut patch = Map::new();
        patch.insert("listFontSize".into(), json!(14));
        patch.insert("zeta".into(), json!(2));
        files.save_config_raw(patch).unwrap();
        let text = std::fs::read_to_string(files.config_path()).unwrap();
        assert_eq!(text, "{\n  \"zeta\": 2,\n  \"alpha\": {\n    \"x\": 1\n  },\n  \"listFontSize\": 14\n}");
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

    #[test]
    fn keys_backup_takes_the_next_free_name_and_is_reported_once() {
        let files = Files::new(temp_dir("keys"));
        std::fs::write(files.keys_path(), "old 1").unwrap();
        std::fs::write(files.dir.join("keys.ps1.bak"), "older").unwrap();
        let bak = files.keys_write("template", true).unwrap().unwrap();
        assert!(bak.ends_with("keys.ps1.bak-2"), "{bak}");
        assert_eq!(std::fs::read_to_string(&bak).unwrap(), "old 1");
        assert_eq!(files.keys_read().unwrap(), "template");
        assert_eq!(files.take_keys_migrated(), Some(bak));
        assert_eq!(files.take_keys_migrated(), None);
    }
}
