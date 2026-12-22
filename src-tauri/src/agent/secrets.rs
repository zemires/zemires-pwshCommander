// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The agent's API keys and tokens: %APPDATA%\pwshCommander\secrets.json (formerly src/main/agent/secrets.ts in the Electron build).
//! Written in Electron's safeStorage format, so both builds read each other's keys: each value is base64 of
//! `v10` + a 12-byte nonce + AES-256-GCM ciphertext and tag. The AES key is Chromium's, in the `Local State`
//! file next to it (`os_crypt.encrypted_key`: base64 of `DPAPI` + the key protected with DPAPI for this
//! Windows user). Values never leave Rust: the page only learns whether one is stored.
use std::path::PathBuf;
use std::sync::Mutex;

use aes_gcm::aead::{Aead, Generate, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Map, Value};

use crate::files::write_atomic;

const PREFIX: &[u8] = b"v10";
const DPAPI: &[u8] = b"DPAPI";

pub struct Secrets {
    path: PathBuf,
    local_state: PathBuf,
    key: Mutex<Option<[u8; 32]>>,
}

fn read_object(path: &std::path::Path) -> Map<String, Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(t.trim_start_matches('\u{feff}')).ok())
        .and_then(|v| match v {
            Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default()
}

impl Secrets {
    /// `dir` is %APPDATA%\pwshCommander: Electron's userData, where its `Local State` lives too.
    pub fn new(dir: PathBuf) -> Self {
        Secrets {
            path: dir.join("secrets.json"),
            local_state: dir.join("Local State"),
            key: Mutex::new(None),
        }
    }

    /// The AES key from Local State; with `create`, a new one is made and saved when there is none.
    fn key(&self, create: bool) -> Result<[u8; 32], String> {
        let mut cached = self.key.lock().unwrap();
        if let Some(k) = *cached {
            return Ok(k);
        }
        let mut state = read_object(&self.local_state);
        let stored = state
            .get("os_crypt")
            .and_then(|o| o.get("encrypted_key"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let key = match stored {
            Some(b64) => {
                let raw = B64
                    .decode(b64)
                    .map_err(|_| "Local State has an invalid key".to_string())?;
                let blob = raw
                    .strip_prefix(DPAPI)
                    .ok_or("Local State has a key of another kind")?;
                let plain = dpapi::unprotect(blob)?;
                <[u8; 32]>::try_from(plain.as_slice())
                    .map_err(|_| "Local State has a key of another length".to_string())?
            }
            None if create => {
                let k: [u8; 32] = Generate::generate();
                let mut wrapped = DPAPI.to_vec();
                wrapped.extend(dpapi::protect(&k)?);
                let os_crypt = state
                    .entry("os_crypt")
                    .or_insert_with(|| Value::Object(Map::new()));
                if !os_crypt.is_object() {
                    *os_crypt = Value::Object(Map::new());
                }
                os_crypt
                    .as_object_mut()
                    .unwrap()
                    .insert("encrypted_key".into(), Value::String(B64.encode(wrapped)));
                write_atomic(
                    &self.local_state,
                    &serde_json::to_string(&state).map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;
                k
            }
            None => return Err("No key stored".into()),
        };
        *cached = Some(key);
        Ok(key)
    }

    fn read(&self) -> Map<String, Value> {
        read_object(&self.path)
            .into_iter()
            .filter(|(_, v)| v.is_string())
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<String> {
        let enc = self.read().get(id)?.as_str()?.to_string();
        let raw = B64.decode(enc).ok()?;
        let rest = raw.strip_prefix(PREFIX)?;
        if rest.len() < 12 + 16 {
            return None;
        }
        let (nonce, data) = rest.split_at(12);
        let nonce = Nonce::try_from(nonce).ok()?;
        let key = self.key(false).ok()?;
        let plain = Aes256Gcm::new(&key.into())
            .decrypt(&nonce, data)
            .ok()?;
        String::from_utf8(plain).ok()
    }

    /// Stores the value encrypted; "" deletes it.
    pub fn set(&self, id: &str, value: &str) -> Result<(), String> {
        let mut all = self.read();
        if value.is_empty() {
            if all.shift_remove(id).is_none() {
                return Ok(());
            }
        } else {
            let key = self.key(true)?;
            let nonce = Nonce::generate();
            let data = Aes256Gcm::new(&key.into())
                .encrypt(&nonce, value.as_bytes())
                .map_err(|_| "Could not encrypt the key".to_string())?;
            let mut out = PREFIX.to_vec();
            out.extend_from_slice(&nonce);
            out.extend(data);
            all.insert(id.to_string(), Value::String(B64.encode(out)));
        }
        write_atomic(
            &self.path,
            &serde_json::to_string_pretty(&all).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())
    }

    pub fn has(&self, id: &str) -> bool {
        self.get(id).is_some()
    }

    pub fn ids(&self) -> Vec<String> {
        self.read().keys().cloned().collect()
    }

    /// Removes the tokens of the GitHub sign-in that GitHub Models used (retired by GitHub, removed from the
    /// app): a provider signed in that way has its login stored as `<id>#github-login` next to the token.
    /// Returns the provider ids it removed. As Electron's SecretStore.dropGithubSignIns.
    pub fn drop_github_sign_ins(&self) -> Result<Vec<String>, String> {
        const GITHUB_LOGIN: &str = "#github-login";
        let ids = self.ids();
        let signed_in: Vec<String> =
            ids.iter().filter_map(|k| k.strip_suffix(GITHUB_LOGIN)).map(str::to_string).collect();
        for id in &signed_in {
            if ids.contains(id) {
                self.set(id, "")?;
            }
            self.set(&format!("{id}{GITHUB_LOGIN}"), "")?;
        }
        Ok(signed_in)
    }
}

mod dpapi {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CryptProtectData, CryptUnprotectData,
    };

    fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        // SAFETY: DPAPI allocated out.pbData with LocalAlloc; copied, then freed once.
        unsafe {
            let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            let _ = LocalFree(Some(HLOCAL(out.pbData.cast())));
            v
        }
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB::default();
        // SAFETY: input points at `data` for the call; out is filled by DPAPI.
        unsafe { CryptProtectData(&input, windows::core::w!(""), None, None, None, 0, &mut out) }
            .map_err(|e| format!("DPAPI: {e}"))?;
        Ok(take(out))
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB::default();
        // SAFETY: as protect.
        unsafe { CryptUnprotectData(&input, None, None, None, None, 0, &mut out) }
            .map_err(|e| format!("DPAPI: {e}"))?;
        Ok(take(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pwshcmd-secrets-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn stores_in_electrons_format_and_reads_back() {
        let d = temp_dir("roundtrip");
        let s = Secrets::new(d.clone());
        assert_eq!(s.get("p"), None);
        s.set("p", "sk-test-1").unwrap();
        // A second store (another process, or Electron) reads it with the key from Local State.
        let again = Secrets::new(d.clone());
        assert_eq!(again.get("p").as_deref(), Some("sk-test-1"));
        assert_eq!(again.ids(), vec!["p".to_string()]);
        let raw = B64
            .decode(read_object(&d.join("secrets.json"))["p"].as_str().unwrap())
            .unwrap();
        assert!(raw.starts_with(b"v10"));
        let state = read_object(&d.join("Local State"));
        let key = B64
            .decode(state["os_crypt"]["encrypted_key"].as_str().unwrap())
            .unwrap();
        assert!(key.starts_with(b"DPAPI"));
        s.set("p", "").unwrap();
        assert!(!again.has("p"));
    }

    #[test]
    fn drops_the_retired_github_sign_ins_only() {
        let d = temp_dir("github");
        let s = Secrets::new(d.clone());
        s.set("gh", "ghu_token").unwrap();
        s.set("gh#github-login", "octocat").unwrap();
        s.set("claude", "sk-ant").unwrap();
        // A login whose token was already removed by hand.
        s.set("old#github-login", "octocat").unwrap();
        assert_eq!(s.drop_github_sign_ins().unwrap(), vec!["gh".to_string(), "old".to_string()]);
        assert_eq!(s.ids(), vec!["claude".to_string()]);
        assert!(s.drop_github_sign_ins().unwrap().is_empty());
    }

    #[test]
    fn keeps_what_else_local_state_holds_and_its_existing_key() {
        let d = temp_dir("state");
        std::fs::write(d.join("Local State"), r#"{"browser":{"x":1}}"#).unwrap();
        let s = Secrets::new(d.clone());
        s.set("a", "1").unwrap();
        let state = read_object(&d.join("Local State"));
        assert_eq!(state["browser"]["x"], 1);
        let first = state["os_crypt"]["encrypted_key"].clone();
        Secrets::new(d.clone()).set("b", "2").unwrap();
        assert_eq!(
            read_object(&d.join("Local State"))["os_crypt"]["encrypted_key"],
            first
        );
        assert_eq!(Secrets::new(d).get("a").as_deref(), Some("1"));
    }

    /// A fixed value made outside this crate (Node's crypto, AES-256-GCM: key 0..32, nonce 100..112): keys that
    /// earlier versions stored must stay readable when aes-gcm changes.
    #[test]
    fn reads_a_value_stored_by_earlier_versions() {
        let d = temp_dir("fixed");
        std::fs::write(
            d.join("secrets.json"),
            r#"{"p":"djEwZGVmZ2hpamtsbW5vO3DzAAuGO7NcBzmHqAAtDqNCSG1TzeFgBBBGDG+U"}"#,
        )
        .unwrap();
        let s = Secrets::new(d);
        *s.key.lock().unwrap() = Some(std::array::from_fn(|i| i as u8));
        assert_eq!(s.get("p").as_deref(), Some("sk-from-before"));
    }

    #[test]
    fn a_broken_value_reads_as_none() {
        let d = temp_dir("broken");
        let s = Secrets::new(d.clone());
        s.set("ok", "x").unwrap();
        let mut all = read_object(&d.join("secrets.json"));
        all.insert("bad".into(), Value::String(B64.encode(b"v10short")));
        all.insert("num".into(), Value::from(3));
        std::fs::write(d.join("secrets.json"), serde_json::to_string(&all).unwrap()).unwrap();
        assert_eq!(s.get("bad"), None);
        assert_eq!(s.get("num"), None);
        assert_eq!(s.ids(), vec!["ok".to_string(), "bad".to_string()]);
    }

    /// Reads the key Electron stored in the real %APPDATA%\pwshCommander (run by hand: --ignored).
    #[test]
    #[ignore]
    fn reads_electrons_own_secrets() {
        let dir = PathBuf::from(std::env::var("APPDATA").unwrap()).join("pwshCommander");
        let s = Secrets::new(dir);
        for id in s.ids() {
            let v = s.get(&id);
            println!(
                "{id}: {}",
                if v.is_some() {
                    "decrypted"
                } else {
                    "NOT decrypted"
                }
            );
            assert!(v.is_some());
        }
    }
}
