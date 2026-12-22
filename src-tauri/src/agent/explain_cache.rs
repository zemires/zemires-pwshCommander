// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The explain viewer's cache (#174, design §8): finished explanations as JSON, one file per key, in
//! `%LOCALAPPDATA%\pwshCommander\explain`. The page computes the key (SHA-256 of what decides the answer) and never
//! names a path; the cache holds at most MAX_ENTRIES files and MAX_BYTES together, the oldest removed first.
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::Value;
use tauri::State;

use crate::files::write_atomic;

const MAX_ENTRIES: usize = 2000;
const MAX_BYTES: u64 = 50 * 1024 * 1024;
/// One entry, as JSON text (guard: the page's value).
pub const MAX_VALUE: usize = 1024 * 1024;

pub struct ExplainCache {
    dir: PathBuf,
    /// Puts and clears one at a time (a put prunes the folder).
    lock: Mutex<()>,
}

/// A key is a SHA-256 in lower-case hex: nothing else becomes a file name.
fn valid_key(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl ExplainCache {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir, lock: Mutex::new(()) }
    }

    pub fn from_env() -> Self {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        Self::new(local.join("pwshCommander").join("explain"))
    }

    fn file(&self, key: &str) -> Result<PathBuf, String> {
        if !valid_key(key) {
            return Err("Invalid cache key".into());
        }
        Ok(self.dir.join(format!("{key}.json")))
    }

    /// The entry, or None when there is none or it is not JSON.
    pub fn get(&self, key: &str) -> Result<Option<Value>, String> {
        let text = match std::fs::read_to_string(self.file(key)?) {
            Ok(t) => t,
            Err(_) => return Ok(None),
        };
        Ok(serde_json::from_str(&text).ok())
    }

    pub fn put(&self, key: &str, value: &Value) -> Result<(), String> {
        let path = self.file(key)?;
        let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
        if text.len() > MAX_VALUE {
            return Err("Explanation too large to cache".into());
        }
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        write_atomic(&path, &text).map_err(|e| e.to_string())?;
        prune(&self.dir, MAX_ENTRIES, MAX_BYTES);
        Ok(())
    }

    pub fn clear(&self) -> Result<(), String> {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        for (p, _, _) in entries(&self.dir) {
            let _ = std::fs::remove_file(p);
        }
        Ok(())
    }
}

/// The cache's `.json` files with their size and last write, oldest first.
fn entries(dir: &Path) -> Vec<(PathBuf, u64, std::time::SystemTime)> {
    let mut out: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            Some((e.path(), m.len(), m.modified().ok()?))
        })
        .collect();
    out.sort_by_key(|(_, _, t)| *t);
    out
}

/// Removes the oldest entries until at most `max_entries` and `max_bytes` remain.
fn prune(dir: &Path, max_entries: usize, max_bytes: u64) {
    let all = entries(dir);
    let mut count = all.len();
    let mut bytes: u64 = all.iter().map(|(_, n, _)| n).sum();
    for (p, n, _) in all {
        if count <= max_entries && bytes <= max_bytes {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            count -= 1;
            bytes -= n;
        }
    }
}

#[tauri::command]
pub fn explain_cache_get(cache: State<'_, ExplainCache>, key: String) -> Result<Option<Value>, String> {
    cache.get(&key)
}

#[tauri::command]
pub fn explain_cache_put(cache: State<'_, ExplainCache>, key: String, value: Value) -> Result<(), String> {
    cache.put(&key, &value)
}

#[tauri::command]
pub fn explain_cache_clear(cache: State<'_, ExplainCache>) -> Result<(), String> {
    cache.clear()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("pc-explain-cache-{}-{}", std::process::id(), rand_suffix()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn rand_suffix() -> u128 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    }

    const K: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn keeps_and_returns_an_entry_by_its_key() {
        let dir = temp();
        let c = ExplainCache::new(dir.join("explain"));
        assert_eq!(c.get(K).unwrap(), None);
        c.put(K, &json!({ "markdown": "## What it is", "at": 1 })).unwrap();
        assert_eq!(c.get(K).unwrap(), Some(json!({ "markdown": "## What it is", "at": 1 })));
        c.clear().unwrap();
        assert_eq!(c.get(K).unwrap(), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_keys_that_are_not_a_sha256_and_values_that_are_too_large() {
        let c = ExplainCache::new(temp());
        for bad in ["", "..\\x", &K.to_uppercase(), &K[1..], &format!("{}/", &K[1..])] {
            assert!(c.get(bad).is_err(), "{bad}");
            assert!(c.put(bad, &json!(1)).is_err(), "{bad}");
        }
        assert!(c.put(K, &json!("x".repeat(MAX_VALUE))).is_err());
    }

    #[test]
    fn prunes_the_oldest_entries_first() {
        let dir = temp();
        for i in 0..5 {
            std::fs::write(dir.join(format!("{i}.json")), "x".repeat(10)).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        prune(&dir, 3, 1000);
        let left: Vec<String> = entries(&dir).into_iter().map(|(p, _, _)| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(left, ["2.json", "3.json", "4.json"]);
        prune(&dir, 10, 15);
        assert_eq!(entries(&dir).len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
