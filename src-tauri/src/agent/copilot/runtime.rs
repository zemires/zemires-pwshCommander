// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! GitHub Copilot's runtime, downloaded on demand (docs/design/plans/2026-12-17-copilot-provider.md, Task 2b).
//!
//! The installer does not carry it (about 118 MB to download, 218 MB unpacked): a user who sets up a Copilot
//! provider downloads it from the `github/copilot-cli` release the copilot-sdk crate pins. The archive must have
//! the SHA-256 in `copilot-runtime.json` (pinned in the app, never read from the release at run time), every
//! entry is unpacked through `safe_join`, and the runtime's executables must carry GitHub's Authenticode
//! signature. It lives in `%LOCALAPPDATA%\pwshCommander\copilot-runtime\<version>`, written as `<version>.partial`
//! and renamed when complete; older versions are removed after an install. Nothing downloads by itself.
use std::collections::HashMap;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use futures_util::StreamExt;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::agent::http::is_loopback;

/// The pinned runtime: its version and, per platform, the archive's URL, SHA-256 and size.
pub const PIN_JSON: &str = include_str!("../../../copilot-runtime.json");

/// Test hook: the archive's URL, honoured only on this computer (as PWSHCMD_UPDATE_URL).
pub const URL_VAR: &str = "PWSHCMD_COPILOT_RUNTIME_URL";

/// The runtime program, relative to a version's folder.
const PROGRAM: &str = "copilot-runtime.exe";

/// Hosts a GitHub release download may redirect to.
const DOWNLOAD_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

/// Files that must carry GitHub's signature.
const SIGNED: &[&str] = &[PROGRAM, "runtime.node"];
pub const SIGNER: &str = "GitHub, Inc.";

#[derive(Deserialize, Clone, Debug)]
pub struct Asset {
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Pin {
    pub version: String,
    pub assets: HashMap<String, Asset>,
}

pub fn pin() -> Pin {
    serde_json::from_str(PIN_JSON).expect("copilot-runtime.json")
}

/// The release's platform name for this build.
pub fn platform() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "win32-arm64"
    } else {
        "win32-x64"
    }
}

/// What the page shows (src/shared/agent.ts `CopilotRuntime`).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum RuntimeStatus {
    Missing { version: String, size: u64 },
    /// An older version is installed; this app needs `version`.
    #[serde(rename_all = "camelCase")]
    Outdated {
        version: String,
        installed: String,
        size: u64,
    },
    Installing {
        received: u64,
        total: u64,
        verifying: bool,
    },
    Ready { version: String },
}

/// Checks the unpacked runtime (Authenticode in the app; a stand-in in tests).
pub type Verifier = fn(&Path) -> Result<(), String>;

pub struct RuntimeStore {
    base: PathBuf,
    pin: Pin,
    verify: Verifier,
    progress: Mutex<Option<RuntimeStatus>>,
    cancel: Mutex<Option<Arc<AtomicBool>>>,
}

impl RuntimeStore {
    pub fn new(base: PathBuf, pin: Pin, verify: Verifier) -> Self {
        RuntimeStore {
            base,
            pin,
            verify,
            progress: Mutex::new(None),
            cancel: Mutex::new(None),
        }
    }

    /// `%LOCALAPPDATA%\pwshCommander\copilot-runtime`, the pinned version, GitHub's signature.
    pub fn from_env() -> Self {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        Self::new(local.join("pwshCommander").join("copilot-runtime"), pin(), verify_signatures)
    }

    pub fn version(&self) -> &str {
        &self.pin.version
    }

    fn asset(&self) -> Result<&Asset, String> {
        self.pin
            .assets
            .get(platform())
            .ok_or_else(|| format!("GitHub Copilot's runtime is not available for {}", platform()))
    }

    fn program_in(&self, dir: &Path) -> PathBuf {
        dir.join("prebuilds").join(platform()).join(PROGRAM)
    }

    /// The runtime program of the pinned version, when installed.
    pub fn program(&self) -> Option<PathBuf> {
        let p = self.program_in(&self.base.join(&self.pin.version));
        p.is_file().then_some(p)
    }

    /// Installed versions (folders holding a runtime), other than unfinished ones.
    fn installed(&self) -> Vec<String> {
        let Ok(dir) = std::fs::read_dir(&self.base) else {
            return Vec::new();
        };
        dir.filter_map(Result::ok)
            .filter(|e| e.path().is_dir())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| !n.ends_with(".partial") && self.program_in(&self.base.join(n)).is_file())
            .collect()
    }

    pub fn status(&self) -> RuntimeStatus {
        if let Some(p) = self.progress.lock().unwrap().clone() {
            return p;
        }
        let size = self.asset().map(|a| a.size).unwrap_or(0);
        let version = self.pin.version.clone();
        if self.program().is_some() {
            return RuntimeStatus::Ready { version };
        }
        match self.installed().into_iter().next() {
            Some(installed) => RuntimeStatus::Outdated {
                version,
                installed,
                size,
            },
            None => RuntimeStatus::Missing { version, size },
        }
    }

    /// The URL to download from: the pinned one, or the test hook's on this computer.
    fn url(&self) -> Result<Url, String> {
        let asset = self.asset()?;
        if let Some(v) = std::env::var(URL_VAR).ok().filter(|v| !v.is_empty()) {
            let u = Url::parse(&v).map_err(|e| format!("{URL_VAR}: {e}"))?;
            if !is_loopback(&u) {
                return Err(format!("{URL_VAR} must point at this computer"));
            }
            return Ok(u);
        }
        Url::parse(&asset.url).map_err(|e| e.to_string())
    }

    /// Stops a running install; it then fails with "Cancelled" and leaves nothing behind.
    pub fn cancel(&self) {
        if let Some(c) = self.cancel.lock().unwrap().as_ref() {
            c.store(true, Ordering::SeqCst);
        }
    }

    /// Deletes every installed version (and unfinished downloads).
    pub fn remove(&self) -> Result<(), String> {
        if self.progress.lock().unwrap().is_some() {
            return Err("GitHub Copilot's runtime is being downloaded".into());
        }
        match std::fs::remove_dir_all(&self.base) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Could not remove {}: {e}", self.base.display())),
        }
    }

    /// Downloads, checks, unpacks and installs the pinned runtime. `report` gets the progress.
    pub async fn install(&self, client: &reqwest::Client, report: impl Fn(&RuntimeStatus)) -> Result<RuntimeStatus, String> {
        let url = self.url()?;
        self.install_from(client, url, report).await
    }

    async fn install_from(
        &self,
        client: &reqwest::Client,
        url: Url,
        report: impl Fn(&RuntimeStatus),
    ) -> Result<RuntimeStatus, String> {
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut c = self.cancel.lock().unwrap();
            if c.is_some() {
                return Err("GitHub Copilot's runtime is already being downloaded".into());
            }
            *c = Some(cancel.clone());
        }
        let asset = self.asset().cloned();
        let set = |s: Option<RuntimeStatus>| {
            if let Some(s) = &s {
                report(s);
            }
            *self.progress.lock().unwrap() = s;
        };
        let partial = self.base.join(format!("{}.partial", self.pin.version));
        let result = async {
            let asset = asset?;
            let _ =std::fs::remove_dir_all(&partial);
            std::fs::create_dir_all(&partial).map_err(|e| format!("{}: {e}", partial.display()))?;
            let tgz = partial.join("runtime.tgz");
            set(Some(RuntimeStatus::Installing {
                received: 0,
                total: asset.size,
                verifying: false,
            }));
            download(client, url, &tgz, &asset, &cancel, |received| {
                set(Some(RuntimeStatus::Installing {
                    received,
                    total: asset.size,
                    verifying: false,
                }))
            })
            .await?;
            set(Some(RuntimeStatus::Installing {
                received: asset.size,
                total: asset.size,
                verifying: true,
            }));
            let rt = partial.join("rt");
            let verify = self.verify;
            let program = self.program_in(&rt);
            let (cancel2, tgz2, rt2) = (cancel.clone(), tgz.clone(), rt.clone());
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                unpack(&tgz2, &rt2, &cancel2)?;
                if !program.is_file() {
                    return Err("The download holds no Copilot runtime".into());
                }
                verify(&rt2)
            })
            .await
            .map_err(|e| e.to_string())??;
            let dest = self.base.join(&self.pin.version);
            let _ = std::fs::remove_dir_all(&dest);
            std::fs::rename(&rt, &dest).map_err(|e| format!("{}: {e}", dest.display()))?;
            Ok::<(), String>(())
        }
        .await;
        let _ = std::fs::remove_dir_all(&partial);
        if result.is_ok() {
            // Older versions are no longer used.
            for v in self.installed() {
                if v != self.pin.version {
                    let _ = std::fs::remove_dir_all(self.base.join(v));
                }
            }
        }
        *self.progress.lock().unwrap() = None;
        *self.cancel.lock().unwrap() = None;
        result?;
        let s = self.status();
        report(&s);
        Ok(s)
    }
}

/// Whether a download may follow a redirect to this URL: GitHub's release hosts over https, or this computer.
pub fn redirect_allowed(u: &Url) -> bool {
    (u.scheme() == "https" && u.host_str().is_some_and(|h| DOWNLOAD_HOSTS.contains(&h))) || is_loopback(u)
}

/// The download's client: GitHub's release redirects only, Windows' TLS.
pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|a| {
            if a.previous().len() > 5 || !redirect_allowed(a.url()) {
                a.stop()
            } else {
                a.follow()
            }
        }))
        .user_agent("pwshCommander")
        .build()
        .expect("HTTP client")
}

/// Streams `url` into `dest`, hashing as it writes; fails on a wrong hash or size, or when cancelled.
async fn download(
    client: &reqwest::Client,
    url: Url,
    dest: &Path,
    asset: &Asset,
    cancel: &AtomicBool,
    progress: impl Fn(u64),
) -> Result<(), String> {
    let res = client.get(url).send().await.map_err(|e| format!("Download failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("Download failed: {} from {}", res.status(), res.url()));
    }
    let mut file = std::fs::File::create(dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    let mut hash = Sha256::new();
    let mut received: u64 = 0;
    let mut reported: u64 = 0;
    let mut body = res.bytes_stream();
    while let Some(chunk) = body.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err("Cancelled".into());
        }
        let chunk = chunk.map_err(|e| format!("Download failed: {e}"))?;
        received += chunk.len() as u64;
        if received > asset.size {
            return Err("The download is larger than expected".into());
        }
        hash.update(&chunk);
        file.write_all(&chunk).map_err(|e| format!("{}: {e}", dest.display()))?;
        if received - reported >= 1 << 20 {
            reported = received;
            progress(received);
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    let got = hex::encode(hash.finalize());
    if received != asset.size || !got.eq_ignore_ascii_case(&asset.sha256) {
        return Err(format!(
            "The download does not match the pinned runtime (SHA-256 {got}, {received} bytes): nothing was installed"
        ));
    }
    Ok(())
}

/// `rel` under `root`, or None for a name that could leave it: `..`, rooted or drive paths, `:` streams.
pub fn safe_join(root: &Path, rel: &Path) -> Option<PathBuf> {
    let mut out = root.to_path_buf();
    let mut any = false;
    for c in rel.components() {
        match c {
            Component::Normal(n) => {
                let s = n.to_str()?;
                if s.contains(':') || s.is_empty() {
                    return None;
                }
                out.push(n);
                any = true;
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    any.then_some(out)
}

/// Parts of the CLI package the runtime does not need (the SDK's runtimeArtifacts `isExcluded`).
pub fn excluded(parts: &[&str]) -> bool {
    const TOP: &[&str] = &[
        "app.js",
        "assets",
        "changelog.json",
        "cli-main.js",
        "copilot",
        "copilot.exe",
        "foundry-local-sdk",
        "index.js",
        // LICENSE.md stays (the SDK drops it): the runtime's licence, next to it.
        "napi-oop-runtime",
        "npm-loader.js",
        "package.json",
        "pvrecorder",
        "queries",
        "README.md",
        "sea-loader.js",
        "webview",
    ];
    let Some(top) = parts.first() else { return true };
    let file = parts.last().copied().unwrap_or("");
    TOP.contains(top)
        || (top.starts_with("tree-sitter") && top.ends_with(".wasm"))
        || (top.starts_with("voice-") && top.ends_with(".js"))
        || file == "cli-native.node"
        || file == "copilot-voice"
        || file.starts_with("copilot-voice.")
        // The SDK skips these folders while walking; a tar lists their files one by one.
        || parts.iter().any(|p| p.starts_with("copilot-voice-assets."))
        || parts.contains(&"mediaremote-adapter")
        || file.starts_with("copilot-runtime-bin")
}

/// Unpacks the release's `.tgz` (its files under `package/`) into `dest`: regular files and folders only,
/// every name through `safe_join`. One unsafe name fails the whole archive.
pub fn unpack(tgz: &Path, dest: &Path, cancel: &AtomicBool) -> Result<(), String> {
    let file = std::fs::File::open(tgz).map_err(|e| format!("{}: {e}", tgz.display()))?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(std::io::BufReader::new(file)));
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let bad = |e: std::io::Error| format!("The runtime archive is damaged: {e}");
    for entry in archive.entries().map_err(bad)? {
        if cancel.load(Ordering::SeqCst) {
            return Err("Cancelled".into());
        }
        let mut entry = entry.map_err(bad)?;
        let raw = entry.path().map_err(bad)?.into_owned();
        let rel = raw.strip_prefix("package").unwrap_or(&raw).to_path_buf();
        let parts: Vec<&str> = rel.iter().filter_map(|p| p.to_str()).collect();
        if parts.is_empty() {
            continue;
        }
        let target = safe_join(dest, &rel).ok_or_else(|| format!("The runtime archive has an unsafe name: {}", raw.display()))?;
        if excluded(&parts) {
            continue;
        }
        let kind = entry.header().entry_type();
        if kind.is_dir() {
            std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        } else if kind.is_file() {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = std::fs::File::create(&target).map_err(|e| format!("{}: {e}", target.display()))?;
            std::io::copy(&mut entry, &mut out).map_err(bad)?;
        }
        // Links and other kinds are not needed by the runtime and are skipped.
    }
    Ok(())
}

/// The runtime's executables must be signed by GitHub (Authenticode, chain valid, no revocation check online).
pub fn verify_signatures(dir: &Path) -> Result<(), String> {
    let prebuilds = dir.join("prebuilds").join(platform());
    for f in SIGNED {
        let p = prebuilds.join(f);
        match authenticode_signer(&p) {
            Ok(s) if s == SIGNER => {}
            Ok(s) => return Err(format!("{f} is signed by {s}, not {SIGNER}: nothing was installed")),
            Err(e) => return Err(format!("{f} has no valid signature ({e}): nothing was installed")),
        }
    }
    Ok(())
}

/// The signer's name of a file with a valid Authenticode signature.
pub fn authenticode_signer(path: &Path) -> Result<String, String> {
    use windows::Win32::Foundation::{HANDLE, HWND};
    use windows::Win32::Security::Cryptography::{CERT_NAME_SIMPLE_DISPLAY_TYPE, CertGetNameStringW};
    use windows::Win32::Security::WinTrust::{
        WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL,
        WTD_CHOICE_FILE, WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE, WTHelperGetProvSignerFromChain,
        WTHelperProvDataFromStateData, WinVerifyTrust,
    };
    use windows::core::PCWSTR;

    let wide: Vec<u16> = path.as_os_str().encode_wide_null();
    let mut file = WINTRUST_FILE_INFO {
        cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(wide.as_ptr()),
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: std::mem::size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: `data` and `file` outlive both calls; the state is closed below whatever the result.
    let status = unsafe { WinVerifyTrust(HWND(std::ptr::null_mut()), &mut action, (&mut data as *mut WINTRUST_DATA).cast()) };
    let name = if status == 0 {
        // SAFETY: the state data of a successful verify; the provider data lives until the close below.
        unsafe {
            let prov = WTHelperProvDataFromStateData(data.hWVTStateData);
            let signer = if prov.is_null() {
                std::ptr::null_mut()
            } else {
                WTHelperGetProvSignerFromChain(prov, 0, false, 0)
            };
            if signer.is_null() || (*signer).csCertChain == 0 || (*signer).pasCertChain.is_null() {
                Err("no signer".to_string())
            } else {
                let cert = (*(*signer).pasCertChain).pCert;
                let mut buf = [0u16; 256];
                let n = CertGetNameStringW(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, None, Some(&mut buf));
                Ok(String::from_utf16_lossy(&buf[..(n as usize).saturating_sub(1)]))
            }
        }
    } else {
        Err(format!("WinVerifyTrust 0x{:08x}", status as u32))
    };
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    // SAFETY: closes the state the verify above opened.
    unsafe {
        let _ = WinVerifyTrust(HWND(std::ptr::null_mut()), &mut action, (&mut data as *mut WINTRUST_DATA).cast());
    }
    let _ = HANDLE::default();
    name
}

trait EncodeWideNull {
    fn encode_wide_null(&self) -> Vec<u16>;
}

impl EncodeWideNull for std::ffi::OsStr {
    fn encode_wide_null(&self) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        self.encode_wide().chain(std::iter::once(0)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use tokio::io::AsyncWriteExt;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pc-copilot-rt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A gzipped tar with these (name, content) entries, names written raw (so unsafe ones can be tested).
    fn tgz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = Vec::new();
        for (name, data) in entries {
            let mut h = [0u8; 512];
            h[..name.len()].copy_from_slice(name.as_bytes());
            h[100..108].copy_from_slice(b"0000644\0");
            h[108..116].copy_from_slice(b"0000000\0");
            h[116..124].copy_from_slice(b"0000000\0");
            h[124..136].copy_from_slice(format!("{:011o}\0", data.len()).as_bytes());
            h[136..148].copy_from_slice(b"00000000000\0");
            h[156] = b'0';
            h[257..263].copy_from_slice(b"ustar\0");
            h[263..265].copy_from_slice(b"00");
            h[148..156].copy_from_slice(b"        ");
            let sum: u32 = h.iter().map(|&b| b as u32).sum();
            h[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
            tar.extend_from_slice(&h);
            tar.extend_from_slice(data);
            tar.resize(tar.len().div_ceil(512) * 512, 0);
        }
        tar.resize(tar.len() + 1024, 0);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&tar).unwrap();
        gz.finish().unwrap()
    }

    fn runtime_tgz() -> Vec<u8> {
        let exe = format!("package/prebuilds/{}/copilot-runtime.exe", platform());
        let node = format!("package/prebuilds/{}/runtime.node", platform());
        tgz(&[
            (&exe, b"exe"),
            (&node, b"node"),
            ("package/schemas/a.json", b"{}"),
            ("package/webview/index.js", b"left out"),
            ("package/tree-sitter-rust.wasm", b"left out"),
        ])
    }

    fn sha(b: &[u8]) -> String {
        hex::encode(Sha256::digest(b))
    }

    fn pin_for(data: &[u8], url: &str) -> Pin {
        let mut assets = HashMap::new();
        assets.insert(
            platform().to_string(),
            Asset {
                url: url.into(),
                sha256: sha(data),
                size: data.len() as u64,
            },
        );
        Pin {
            version: "9.9.9".into(),
            assets,
        }
    }

    fn ok(_: &Path) -> Result<(), String> {
        Ok(())
    }

    /// Serves `body` once per connection on 127.0.0.1, as HTTP/1.1 200.
    async fn serve(body: Vec<u8>) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let body = body.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = tokio::io::AsyncReadExt::read(&mut s, &mut buf).await;
                    let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(&body).await;
                });
            }
        });
        format!("http://{addr}/rt.tgz")
    }

    #[test]
    fn the_pin_names_this_platform() {
        let p = pin();
        let a = p.assets.get(platform()).expect("asset for this platform");
        assert_eq!(a.sha256.len(), 64);
        assert!(a.url.starts_with("https://github.com/github/copilot-cli/releases/download/"));
        assert!(a.url.contains(&p.version));
    }

    /// The pin is the crate's: the runtime version and hashes the copilot-sdk crate was published with.
    #[test]
    fn the_pin_matches_the_copilot_sdk_crate() {
        let out = std::process::Command::new(std::env::var("CARGO").unwrap_or_else(|_| "cargo".into()))
            .args(["metadata", "--format-version", "1", "--manifest-path"])
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"))
            .output()
            .expect("cargo metadata");
        let meta: serde_json::Value = serde_json::from_slice(&out.stdout).expect("metadata JSON");
        let manifest = meta["packages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == "copilot-sdk")
            .and_then(|p| p["manifest_path"].as_str())
            .expect("copilot-sdk in cargo metadata");
        let text = std::fs::read_to_string(Path::new(manifest).with_file_name("cli-version-in-process.txt")).unwrap();
        let fields: HashMap<&str, &str> = text.lines().filter_map(|l| l.split_once('=')).collect();
        let p = pin();
        assert_eq!(fields["version"], p.version, "copilot-runtime.json pins another runtime: run scripts/copilot-runtime-pin.ts");
        for (plat, a) in &p.assets {
            assert_eq!(fields[format!("copilot-{plat}").as_str()], a.sha256, "{plat}");
        }
    }

    #[test]
    fn unsafe_names_are_refused() {
        let root = Path::new(r"C:\rt");
        assert_eq!(safe_join(root, Path::new("a/b.txt")), Some(PathBuf::from(r"C:\rt\a\b.txt")));
        assert!(safe_join(root, Path::new("../x")).is_none());
        assert!(safe_join(root, Path::new("a/../../x")).is_none());
        assert!(safe_join(root, Path::new(r"\x")).is_none());
        assert!(safe_join(root, Path::new("C:/x")).is_none());
        assert!(safe_join(root, Path::new("C:x")).is_none());
        assert!(safe_join(root, Path::new("a.txt:stream")).is_none());
        assert!(safe_join(root, Path::new("")).is_none());
    }

    #[test]
    fn an_archive_with_an_unsafe_name_fails_whole() {
        let d = temp("unsafe");
        for bad in ["package/../../evil.txt", "/abs.txt", "C:/drive.txt"] {
            std::fs::write(d.join("a.tgz"), tgz(&[("package/ok.txt", b"ok"), (bad, b"bad")])).unwrap();
            let e = unpack(&d.join("a.tgz"), &d.join("out"), &AtomicBool::new(false)).unwrap_err();
            assert!(e.contains("unsafe name"), "{bad}: {e}");
        }
        assert!(!d.parent().unwrap().join("evil.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn unpack_leaves_out_what_the_runtime_does_not_need() {
        let d = temp("unpack");
        std::fs::write(d.join("a.tgz"), runtime_tgz()).unwrap();
        unpack(&d.join("a.tgz"), &d.join("out"), &AtomicBool::new(false)).unwrap();
        let mut s = String::new();
        std::fs::File::open(d.join("out").join("prebuilds").join(platform()).join("runtime.node"))
            .unwrap()
            .read_to_string(&mut s)
            .unwrap();
        assert_eq!(s, "node");
        assert!(d.join("out/schemas/a.json").is_file());
        assert!(!d.join("out/webview").exists());
        assert!(!d.join("out/tree-sitter-rust.wasm").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn excluded_matches_the_sdk() {
        assert!(excluded(&["webview", "index.js"]));
        assert!(excluded(&["tree-sitter-go.wasm"]));
        assert!(excluded(&["prebuilds", "win32-x64", "copilot-voice.832a.exe"]));
        assert!(excluded(&["prebuilds", "win32-x64", "copilot-voice-assets.c8c5", "x.dll"]));
        assert!(!excluded(&["prebuilds", "win32-x64", "runtime.node"]));
        assert!(!excluded(&["ripgrep", "bin", "win32-x64", "rg.exe"]));
    }

    #[test]
    fn redirects_go_only_to_githubs_release_hosts() {
        assert!(redirect_allowed(&Url::parse("https://release-assets.githubusercontent.com/x").unwrap()));
        assert!(redirect_allowed(&Url::parse("https://objects.githubusercontent.com/x").unwrap()));
        assert!(!redirect_allowed(&Url::parse("http://objects.githubusercontent.com/x").unwrap()));
        assert!(!redirect_allowed(&Url::parse("https://example.com/x").unwrap()));
        assert!(redirect_allowed(&Url::parse("http://127.0.0.1:9/x").unwrap()));
    }

    #[tokio::test]
    async fn installs_a_matching_download_and_removes_older_versions() {
        let data = runtime_tgz();
        let url = serve(data.clone()).await;
        let base = temp("install");
        std::fs::create_dir_all(base.join("1.0.0").join("prebuilds").join(platform())).unwrap();
        std::fs::write(base.join("1.0.0").join("prebuilds").join(platform()).join(PROGRAM), b"old").unwrap();
        let store = RuntimeStore::new(base.clone(), pin_for(&data, &url), ok);
        assert_eq!(
            store.status(),
            RuntimeStatus::Outdated {
                version: "9.9.9".into(),
                installed: "1.0.0".into(),
                size: data.len() as u64
            }
        );
        let seen = Mutex::new(Vec::new());
        let s = store
            .install_from(&client(), Url::parse(&url).unwrap(), |s| seen.lock().unwrap().push(s.clone()))
            .await
            .unwrap();
        assert_eq!(s, RuntimeStatus::Ready { version: "9.9.9".into() });
        assert!(store.program().unwrap().ends_with(PROGRAM));
        assert!(!base.join("1.0.0").exists(), "the older version is removed");
        assert!(!base.join("9.9.9.partial").exists());
        assert!(seen.lock().unwrap().iter().any(|s| matches!(s, RuntimeStatus::Installing { verifying: true, .. })));
        store.remove().unwrap();
        assert!(matches!(store.status(), RuntimeStatus::Missing { .. }));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_download_with_another_hash_installs_nothing() {
        let data = runtime_tgz();
        let url = serve(data.clone()).await;
        let base = temp("hash");
        let mut p = pin_for(&data, &url);
        p.assets.get_mut(platform()).unwrap().sha256 = "0".repeat(64);
        let store = RuntimeStore::new(base.clone(), p, ok);
        let e = store.install_from(&client(), Url::parse(&url).unwrap(), |_| {}).await.unwrap_err();
        assert!(e.contains("does not match the pinned runtime"), "{e}");
        assert!(store.program().is_none());
        assert!(!base.join("9.9.9.partial").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_failed_verification_installs_nothing() {
        let data = runtime_tgz();
        let url = serve(data.clone()).await;
        let base = temp("verify");
        fn unsigned(_: &Path) -> Result<(), String> {
            Err("not signed".into())
        }
        let store = RuntimeStore::new(base.clone(), pin_for(&data, &url), unsigned);
        let e = store.install_from(&client(), Url::parse(&url).unwrap(), |_| {}).await.unwrap_err();
        assert_eq!(e, "not signed");
        assert!(store.program().is_none());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The real release archive through the whole install: pinned hash, unpacking, GitHub's signatures.
    /// `PWSHCMD_TEST_COPILOT_TGZ` = a downloaded github-copilot-<version>-win32-x64.tgz (served here on loopback).
    #[tokio::test]
    #[ignore = "needs the real runtime archive (118 MB)"]
    async fn installs_the_real_runtime() {
        let tgz = std::env::var("PWSHCMD_TEST_COPILOT_TGZ").expect("PWSHCMD_TEST_COPILOT_TGZ");
        let url = serve(std::fs::read(tgz).unwrap()).await;
        let base = temp("real");
        let store = RuntimeStore::new(base.clone(), pin(), verify_signatures);
        let s = store.install_from(&client(), Url::parse(&url).unwrap(), |_| {}).await.unwrap();
        assert_eq!(s, RuntimeStatus::Ready { version: pin().version });
        let dir = base.join(pin().version);
        assert!(dir.join("LICENSE.md").is_file());
        assert!(!dir.join("webview").exists());
        assert_eq!(authenticode_signer(&store.program().unwrap()).unwrap(), SIGNER);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn cancel_stops_unpacking() {
        let d = temp("cancel");
        std::fs::write(d.join("a.tgz"), runtime_tgz()).unwrap();
        let e = unpack(&d.join("a.tgz"), &d.join("out"), &AtomicBool::new(true)).unwrap_err();
        assert_eq!(e, "Cancelled");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn signatures_are_checked() {
        // A Windows binary signed by Microsoft, and an unsigned file.
        let windir = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let signed = authenticode_signer(&Path::new(&windir).join("explorer.exe"));
        assert!(signed.is_err() || signed.as_deref().unwrap().contains("Microsoft"), "{signed:?}");
        let d = temp("sig");
        std::fs::write(d.join("x.exe"), b"MZ not really").unwrap();
        assert!(authenticode_signer(&d.join("x.exe")).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
