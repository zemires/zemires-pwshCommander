// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! Licence keys (#56): a business licence registers a copy, checked offline. Nothing is sent anywhere, and
//! nothing is limited without one (COMMERCIAL.md); the page shows what this module says.
//!
//! A key is `PCMD1-<payload>.<signature>`: the payload is JSON in base64url, the signature ECDSA P-256 with
//! SHA-256 (ES256, r‖s in base64url) over the text before the dot, `PCMD1-<payload>`. zemires signs with a key
//! in Azure Key Vault that never leaves it (`scripts/issue-licence.ps1`); the public halves are
//! `licence-keys.json`, found by the payload's `kid`. The key is kept in `%APPDATA%\pwshCommander\licence.key`.
use std::path::PathBuf;
use std::sync::LazyLock;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::files::{Files, write_atomic};
use crate::guard;

const PREFIX: &str = "PCMD1-";

/// The date this build was made (YYYY-MM-DD), set by release.yml (`PWSHCMD_BUILD_DATE`, build.rs); empty in
/// local builds, which then make no claim about the licence's updates.
const BUILD_DATE: &str = env!("PWSHCMD_BUILD_DATE");

struct PublicKey {
    kid: String,
    key: VerifyingKey,
}

#[derive(Deserialize)]
struct KeysFile {
    keys: Vec<KeyEntry>,
}

#[derive(Deserialize)]
struct KeyEntry {
    kid: String,
    x: String,
    y: String,
}

fn public_key(x: &str, y: &str) -> Result<VerifyingKey, String> {
    let (x, y) = (STANDARD.decode(x).map_err(|e| e.to_string())?, STANDARD.decode(y).map_err(|e| e.to_string())?);
    if x.len() != 32 || y.len() != 32 {
        return Err("a P-256 coordinate has 32 bytes".into());
    }
    let mut point = vec![4u8];
    point.extend(x);
    point.extend(y);
    VerifyingKey::from_sec1_bytes(&point).map_err(|e| e.to_string())
}

static KEYS: LazyLock<Vec<PublicKey>> = LazyLock::new(|| {
    let file: KeysFile = serde_json::from_str(include_str!("../licence-keys.json")).expect("licence-keys.json");
    file.keys
        .into_iter()
        .map(|k| PublicKey { key: public_key(&k.x, &k.y).expect("licence-keys.json: a key"), kid: k.kid })
        .collect()
});

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
struct Payload {
    v: u32,
    kid: String,
    id: String,
    #[serde(rename = "type")]
    kind: String,
    name: String,
    seats: u32,
    issued: String,
    #[serde(rename = "updatesUntil")]
    updates_until: String,
}

/// What the page shows of a registered key (`LicenceInfo` in src/shared/licence.ts).
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LicenceInfo {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub seats: u32,
    pub issued: String,
    pub updates_until: String,
    /// This build's date, '' when unknown (a local build).
    pub build_date: String,
    /// False when this build is newer than the licence's updates (honour-based: it still runs).
    pub covers_build: bool,
}

/// YYYY-MM-DD of a real day.
fn is_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || !b.iter().enumerate().all(|(i, &c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() }) {
        return false;
    }
    let num = |r: std::ops::Range<usize>| s[r].parse::<u32>().unwrap_or(0);
    let (y, m, d) = (num(0..4), num(5..7), num(8..10));
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1900..=9999).contains(&y) && (1..=days).contains(&d)
}

/// Whitespace removed: a key pasted from a mail may be wrapped.
fn compact(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

/// The payload of a key whose signature checks with the key its kid names; its fields are not checked yet.
fn signed_payload(text: &str, keys: &[PublicKey]) -> Result<Payload, String> {
    const INVALID: &str = "This is not a pwshCommander licence key.";
    let text = compact(text);
    let rest = text.strip_prefix(PREFIX).ok_or(INVALID)?;
    let (payload_b64, sig_b64) = rest.split_once('.').ok_or(INVALID)?;
    let payload = URL_SAFE_NO_PAD.decode(payload_b64).map_err(|_| INVALID)?;
    let sig = URL_SAFE_NO_PAD.decode(sig_b64).map_err(|_| INVALID)?;
    let p: Payload = serde_json::from_slice(&payload).map_err(|_| INVALID)?;
    if p.v != 1 {
        return Err("This licence key is for a newer version of pwshCommander.".into());
    }
    let key = keys.iter().find(|k| k.kid == p.kid).ok_or("This licence key was signed with a key this version does not know.")?;
    let sig = Signature::from_slice(&sig).map_err(|_| INVALID)?;
    let signed = &text[..PREFIX.len() + payload_b64.len()];
    key.key.verify(signed.as_bytes(), &sig).map_err(|_| "The licence key's signature is not valid: check that it was copied completely.")?;
    Ok(p)
}

fn check(text: &str, keys: &[PublicKey]) -> Result<Payload, String> {
    const INVALID: &str = "This is not a pwshCommander licence key.";
    let p = signed_payload(text, keys)?;
    let fields_ok = matches!(p.kind.as_str(), "business" | "site")
        && !p.id.trim().is_empty()
        && p.id.len() <= 100
        && !p.name.trim().is_empty()
        && p.name.len() <= 200
        && p.seats >= 1
        && is_date(&p.issued)
        && is_date(&p.updates_until);
    if !fields_ok {
        return Err(INVALID.into());
    }
    Ok(p)
}

fn info(p: Payload, build_date: &str) -> LicenceInfo {
    // Dates as YYYY-MM-DD compare as text.
    let covers_build = build_date.is_empty() || build_date <= p.updates_until.as_str();
    LicenceInfo {
        id: p.id,
        kind: p.kind,
        name: p.name,
        seats: p.seats,
        issued: p.issued,
        updates_until: p.updates_until,
        build_date: build_date.to_string(),
        covers_build,
    }
}

/// The key's content when it is genuine, else why not.
pub fn verify(text: &str) -> Result<LicenceInfo, String> {
    check(text, &KEYS).map(|p| info(p, BUILD_DATE))
}

fn path(files: &Files) -> PathBuf {
    files.dir.join("licence.key")
}

/// The registered key, if there is one and it is genuine (a broken or foreign file counts as none).
pub fn status(files: &Files) -> Option<LicenceInfo> {
    let text = std::fs::read_to_string(path(files)).ok()?;
    verify(&text).ok()
}

/// Checks the key and keeps it; nothing is written for a key that is not genuine.
pub fn register(files: &Files, text: &str) -> Result<LicenceInfo, String> {
    let info = verify(crate::applog::checked("licence_register", guard::licence_text(text))?)?;
    write_atomic(&path(files), &(compact(text) + "\r\n")).map_err(|e| e.to_string())?;
    Ok(info)
}

pub fn remove(files: &Files) -> Result<(), String> {
    match std::fs::remove_file(path(files)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

#[tauri::command]
pub fn licence_status(files: State<'_, Files>) -> Option<LicenceInfo> {
    status(&files)
}

#[tauri::command]
pub fn licence_register(files: State<'_, Files>, text: String) -> Result<LicenceInfo, String> {
    register(&files, &text)
}

#[tauri::command]
pub fn licence_remove(files: State<'_, Files>) -> Result<(), String> {
    remove(&files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::SigningKey;
    use p256::ecdsa::signature::Signer;

    fn signing_key() -> SigningKey {
        SigningKey::from_slice(&[7u8; 32]).unwrap()
    }

    fn test_keys() -> Vec<PublicKey> {
        vec![PublicKey { kid: "t".into(), key: *signing_key().verifying_key() }]
    }

    const PAYLOAD: &str = r#"{"v":1,"kid":"t","id":"PC-2026-0001","type":"business","name":"Example AG","seats":5,"issued":"2026-12-17","updatesUntil":"2027-12-17"}"#;

    fn issue(payload: &str, key: &SigningKey) -> String {
        let head = format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(payload));
        let sig: Signature = key.sign(head.as_bytes());
        format!("{head}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }

    #[test]
    fn a_genuine_key_gives_its_content() {
        let p = check(&issue(PAYLOAD, &signing_key()), &test_keys()).unwrap();
        let i = info(p, "2027-03-01");
        assert_eq!(i.name, "Example AG");
        assert_eq!(i.kind, "business");
        assert_eq!(i.seats, 5);
        assert_eq!(i.updates_until, "2027-12-17");
        assert!(i.covers_build);
    }

    #[test]
    fn a_wrapped_key_with_spaces_and_line_breaks_still_checks() {
        let key = issue(PAYLOAD, &signing_key());
        let wrapped: String = key.chars().collect::<Vec<_>>().chunks(40).map(|c| c.iter().collect::<String>()).collect::<Vec<_>>().join("\r\n  ");
        assert!(check(&format!("  {wrapped}\n"), &test_keys()).is_ok());
    }

    #[test]
    fn a_changed_payload_fails_the_signature() {
        let key = issue(PAYLOAD, &signing_key());
        let (head, sig) = key.split_once('.').unwrap();
        let forged = URL_SAFE_NO_PAD.encode(PAYLOAD.replace("\"seats\":5", "\"seats\":500"));
        let tampered = format!("{PREFIX}{forged}.{sig}");
        assert!(check(&tampered, &test_keys()).unwrap_err().contains("signature"));
        // The signature covers the prefix too.
        let other = format!("PCMD2-{}.{sig}", &head[PREFIX.len()..]);
        assert!(check(&other, &test_keys()).is_err());
    }

    #[test]
    fn a_key_signed_by_another_key_or_an_unknown_kid_is_refused() {
        let other = SigningKey::from_slice(&[9u8; 32]).unwrap();
        assert!(check(&issue(PAYLOAD, &other), &test_keys()).unwrap_err().contains("signature"));
        let unknown = PAYLOAD.replace("\"kid\":\"t\"", "\"kid\":\"zz\"");
        assert!(check(&issue(&unknown, &signing_key()), &test_keys()).unwrap_err().contains("does not know"));
    }

    #[test]
    fn malformed_keys_and_payloads_are_refused() {
        let keys = test_keys();
        for text in ["", "hello", "PCMD1-", "PCMD1-abc", "PCMD1-!!!.???", "PCMD1-e30.AAAA"] {
            assert!(check(text, &keys).is_err(), "{text}");
        }
        let bad = [
            PAYLOAD.replace("\"v\":1", "\"v\":2"),
            PAYLOAD.replace("business", "personal"),
            PAYLOAD.replace("\"seats\":5", "\"seats\":0"),
            PAYLOAD.replace("Example AG", " "),
            PAYLOAD.replace("2027-12-17", "2027-02-30"),
            PAYLOAD.replace("2026-12-17", "17.12.2026"),
            PAYLOAD.replace("}", ",\"extra\":1}"),
        ];
        for p in bad {
            assert!(check(&issue(&p, &signing_key()), &keys).is_err(), "{p}");
        }
    }

    #[test]
    fn a_build_after_the_updates_date_is_not_covered_and_a_local_build_makes_no_claim() {
        let p = || check(&issue(PAYLOAD, &signing_key()), &test_keys()).unwrap();
        assert!(info(p(), "2027-12-17").covers_build);
        assert!(!info(p(), "2027-12-18").covers_build);
        assert!(info(p(), "").covers_build);
    }

    #[test]
    fn dates() {
        for d in ["2026-12-17", "2024-02-29", "2000-02-29", "9999-12-31"] {
            assert!(is_date(d), "{d}");
        }
        for d in ["2026-2-17", "2026-13-01", "2026-00-10", "2023-02-29", "1900-02-29", "2026-04-31", "+026-12-17", "2026-12-1x", ""] {
            assert!(!is_date(d), "{d}");
        }
    }

    /// Signed by the shipped key in Key Vault (scripts/issue-licence.ps1 -Type test): Key Vault's signatures
    /// check here, and a test key is refused once they do.
    const VAULT_SIGNED_TEST_KEY: &str = "PCMD1-eyJ2IjoxLCJraWQiOiIxIiwiaWQiOiJQQy1URVNULTAwMDEiLCJ0eXBlIjoidGVzdCIsIm5hbWUiOiJUZXN0IGZpeHR1cmUsIG5vdCBhIGxpY2VuY2UiLCJzZWF0cyI6MSwiaXNzdWVkIjoiMjAyNi0xMi0xNyIsInVwZGF0ZXNVbnRpbCI6IjIwMjctMTItMTcifQ.f1tmQvJegPvaiblDp6fL53vy1rKpjL750r4gLbvzp5jqJLBjeRORSeLUXp64p0ownO-C2nsD983HP1LtmxkbiQ";

    #[test]
    fn a_key_signed_in_key_vault_checks_with_the_shipped_key_and_a_test_key_is_refused() {
        let p = signed_payload(VAULT_SIGNED_TEST_KEY, &KEYS).unwrap();
        assert_eq!((p.kind.as_str(), p.id.as_str()), ("test", "PC-TEST-0001"));
        assert_eq!(verify(VAULT_SIGNED_TEST_KEY).unwrap_err(), "This is not a pwshCommander licence key.");
        let mut forged = VAULT_SIGNED_TEST_KEY.to_string();
        forged.pop();
        forged.push('A');
        assert!(signed_payload(&forged, &KEYS).is_err());
    }

    #[test]
    fn the_shipped_public_keys_load() {        assert!(!KEYS.is_empty());
        assert!(KEYS.iter().all(|k| !k.kid.is_empty()));
    }

    #[test]
    fn register_keeps_only_a_genuine_key_and_remove_forgets_it() {
        let dir = std::env::temp_dir().join(format!("pwshcmd-licence-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let files = Files::new(dir.clone());
        assert!(status(&files).is_none());
        assert!(register(&files, "PCMD1-nonsense.abc").is_err());
        assert!(!path(&files).exists());
        // A key signed by a test key is not genuine for the app's own keys.
        assert!(register(&files, &issue(&PAYLOAD.replace("\"kid\":\"t\"", "\"kid\":\"1\""), &signing_key())).is_err());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(path(&files), "garbage").unwrap();
        assert!(status(&files).is_none());
        remove(&files).unwrap();
        remove(&files).unwrap();
        assert!(!path(&files).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
