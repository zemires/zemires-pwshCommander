// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Automatic updates for the Tauri build, the port of the Electron build's updater on tauri-plugin-updater.
//
// The feed is the release workflow's `latest.json` (version, installer URL, its minisign signature) next to
// the installer; the plugin checks the signature against `plugins.updater.pubkey` in tauri.conf.json before
// it installs anything. As in Electron, a new version is only announced (`available`): the page asks the
// user, `download` fetches it on their yes (kept in memory, verified), and `install` ends the pwsh sessions,
// starts the installer and exits; the installer restarts the app. Quitting installs a downloaded update too.
// Only the app version and the platform reach the update server.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::applog::{self, Level, Val};
use crate::sessions::Sessions;

/// The first check runs soon after start-up, then every few hours while the app stays open.
const FIRST_CHECK: Duration = Duration::from_secs(5);
const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 3600);
/// How long installing waits for each pwsh to end before starting the installer anyway.
const SESSION_EXIT_MS: u32 = 10_000;

/// UpdateState in src/shared/update.ts.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateState {
    Disabled,
    Idle,
    Checking,
    None,
    Available { version: String },
    Downloading { version: String, percent: u32 },
    Ready { version: String },
    Error { message: String },
}

impl UpdateState {
    fn downloading_or_ready(&self) -> bool {
        matches!(self, Self::Downloading { .. } | Self::Ready { .. })
    }
}

fn is_loopback(u: &Url) -> bool {
    matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

/// The feed's `latest.json`: `PWSHCMD_UPDATE_URL` (a folder, as Electron's) or the shipped endpoint. Only https,
/// or http on loopback for tests. A release build honours the variable only when it points at loopback:
/// anything that can set the user's environment must not be able to redirect updates to another server.
/// A local build (version `0.0.0-dev`, see is_dev_version) never uses the shipped feed: it checks for updates
/// only when the variable names a feed.
pub fn resolve_feed(env: Option<&str>, shipped: Option<&Url>, release: bool, dev: bool) -> Option<Url> {
    let over = env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| Url::parse(&format!("{}/latest.json", s.trim_end_matches('/'))).ok())
        .filter(|u| !release || is_loopback(u));
    let url = over.or_else(|| shipped.filter(|_| !dev).cloned())?;
    (url.scheme() == "https" || (url.scheme() == "http" && is_loopback(&url))).then_some(url)
}

/// The version of a local build: tauri.conf.json keeps `0.0.0-dev`; release and CI builds get theirs from the
/// workflow's config overlay (a tag's version, or `0.0.0-ci.<run>`).
pub fn is_dev_version(version: &str) -> bool {
    version == "0.0.0-dev" || version.starts_with("0.0.0-dev.")
}

/// Percent of a download, 0–100 (0 while the size is unknown).
pub fn percent(done: u64, total: Option<u64>) -> u32 {
    match total {
        Some(t) if t > 0 => ((done.min(t) * 100) / t) as u32,
        _ => 0,
    }
}

#[derive(Default)]
struct Inner {
    state: Option<UpdateState>,
    feed: Option<Url>,
    /// The update found by the last check (announced, not yet downloaded).
    found: Option<Update>,
    /// Downloaded and verified: what `install` runs.
    ready: Option<(Update, Vec<u8>)>,
    listeners: Vec<Channel<UpdateState>>,
}

#[derive(Default)]
pub struct AppUpdater(Mutex<Inner>);

impl AppUpdater {
    pub fn current(&self) -> UpdateState {
        self.0.lock().unwrap().state.clone().unwrap_or(UpdateState::Disabled)
    }

    fn set(&self, s: UpdateState) {
        let mut i = self.0.lock().unwrap();
        i.listeners.retain(|c| c.send(s.clone()).is_ok());
        i.state = Some(s);
    }

    /// Starts checking when there is a feed (see resolve_feed): the first check after a few seconds, then
    /// every few hours.
    pub fn start(app: &AppHandle) {
        let shipped = app
            .config()
            .plugins
            .0
            .get("updater")
            .and_then(|c| c.get("endpoints"))
            .and_then(|e| e.get(0))
            .and_then(|u| u.as_str())
            .and_then(|u| Url::parse(u).ok());
        let env = std::env::var("PWSHCMD_UPDATE_URL").ok();
        let dev = is_dev_version(&app.package_info().version.to_string());
        let Some(feed) = resolve_feed(env.as_deref(), shipped.as_ref(), !cfg!(debug_assertions), dev) else { return };
        let me = app.state::<AppUpdater>();
        me.0.lock().unwrap().feed = Some(feed);
        me.set(UpdateState::Idle);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(FIRST_CHECK).await;
            loop {
                check(&app).await;
                tokio::time::sleep(CHECK_INTERVAL).await;
            }
        });
    }

    /// Quitting with a downloaded update installs it (as electron-updater's autoInstallOnAppQuit).
    pub fn install_on_exit(app: &AppHandle) {
        let ready = app.state::<AppUpdater>().0.lock().unwrap().ready.take();
        if let Some((update, bytes)) = ready {
            install_now(app, &update, &bytes);
        }
    }
}

/// An update step that failed: the error's kind only (its text may name the server or a file).
fn failed(step: &'static str, e: &tauri_plugin_updater::Error) {
    // The updater checks the signature at the end of the download.
    let error = match e {
        tauri_plugin_updater::Error::Io(e) => applog::variant(&e.kind()),
        e => applog::variant(e),
    };
    // Being offline is no error of the app; a download or an install that breaks is.
    let level = if step == "check" { Level::Warn } else { Level::Error };
    applog::log(level, "update_failed", vec![("step", step.into()), ("error", error)]);
}

fn update_event(event: &'static str, version: &str) {
    let f: Vec<(&'static str, Val)> = vec![("version", applog::version(version))];
    applog::log(Level::Info, event, f);
}

async fn check(app: &AppHandle) -> UpdateState {
    let me = app.state::<AppUpdater>();
    let (feed, state) = {
        let i = me.0.lock().unwrap();
        (i.feed.clone(), i.state.clone().unwrap_or(UpdateState::Disabled))
    };
    let Some(feed) = feed else { return UpdateState::Disabled };
    if matches!(state, UpdateState::Checking) || state.downloading_or_ready() {
        return state;
    }
    me.set(UpdateState::Checking);
    let found = match app.updater_builder().endpoints(vec![feed]).and_then(|b| b.build()) {
        Ok(u) => u.check().await,
        Err(e) => Err(e),
    };
    // A download the user started meanwhile wins.
    if me.current().downloading_or_ready() {
        return me.current();
    }
    let next = match found {
        Ok(Some(update)) => {
            let version = update.version.clone();
            update_event("update_found", &version);
            me.0.lock().unwrap().found = Some(update);
            UpdateState::Available { version }
        }
        Ok(None) => UpdateState::None,
        // Offline, server down, bad manifest: try again at the next interval.
        Err(e) => {
            failed("check", &e);
            UpdateState::Error { message: e.to_string().lines().next().unwrap_or_default().to_string() }
        }
    };
    me.set(next.clone());
    next
}

/// Ends the pwsh sessions (pwsh holds the bridge dll the installer replaces), then starts the installer,
/// which exits this process and restarts the app when done.
fn install_now(app: &AppHandle, update: &Update, bytes: &[u8]) {
    app.state::<Sessions>().dispose_all_and_wait(SESSION_EXIT_MS);
    update_event("update_install", &update.version);
    applog::flush();
    if let Err(e) = update.install(bytes) {
        failed("install", &e);
        applog::flush();
        app.state::<AppUpdater>().set(UpdateState::Error { message: e.to_string() });
    }
}

#[tauri::command]
pub fn update_state(updater: State<'_, AppUpdater>) -> UpdateState {
    updater.current()
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateState, String> {
    Ok(check(&app).await)
}

/// Every state change goes to `events`, as the page subscribes to it (`update_subscribe`).
#[tauri::command]
pub fn update_subscribe(updater: State<'_, AppUpdater>, events: Channel<UpdateState>) {
    updater.0.lock().unwrap().listeners.push(events);
}

/// The user agreed: download the announced version (progress through `downloading`, then `ready`).
#[tauri::command]
pub async fn update_download(app: AppHandle) -> Result<(), String> {
    let me = app.state::<AppUpdater>();
    let update = {
        let mut i = me.0.lock().unwrap();
        if !matches!(i.state, Some(UpdateState::Available { .. })) {
            return Ok(());
        }
        i.found.take()
    };
    let Some(update) = update else { return Ok(()) };
    let version = update.version.clone();
    me.set(UpdateState::Downloading { version: version.clone(), percent: 0 });
    let mut done = 0u64;
    let mut shown = 0u32;
    let progress = app.clone();
    let result = update
        .download(
            |n, total| {
                done += n as u64;
                let p = percent(done, total);
                if p != shown {
                    shown = p;
                    progress
                        .state::<AppUpdater>()
                        .set(UpdateState::Downloading { version: version.clone(), percent: p });
                }
            },
            || {},
        )
        .await;
    match result {
        Ok(bytes) => {
            update_event("update_downloaded", &version);
            me.0.lock().unwrap().ready = Some((update, bytes));
            me.set(UpdateState::Ready { version });
        }
        Err(e) => {
            failed("download", &e);
            me.set(UpdateState::Error { message: e.to_string() })
        }
    }
    Ok(())
}

/// Ready: end pwsh, start the installer (it exits this app and starts the new version).
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    let ready = app.state::<AppUpdater>().0.lock().unwrap().ready.take();
    let Some((update, bytes)) = ready else { return Ok(()) };
    tauri::async_runtime::spawn_blocking(move || install_now(&app, &update, &bytes)).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn feed_as_electron() {
        let shipped = url("https://public.zemires.io/pwshCommander-releases/win-x64/latest.json");
        assert_eq!(resolve_feed(None, Some(&shipped), true, false), Some(shipped.clone()));
        assert_eq!(resolve_feed(Some("  "), Some(&shipped), true, false), Some(shipped.clone()));
        // Loopback feeds for tests, in any build; another server only in a debug build.
        assert_eq!(
            resolve_feed(Some("http://127.0.0.1:8123/feed/"), Some(&shipped), true, false),
            Some(url("http://127.0.0.1:8123/feed/latest.json"))
        );
        assert_eq!(resolve_feed(Some("https://evil.example/f"), Some(&shipped), true, false), Some(shipped.clone()));
        assert_eq!(
            resolve_feed(Some("https://mirror.example/f"), None, false, false),
            Some(url("https://mirror.example/f/latest.json"))
        );
        // http only on loopback.
        assert_eq!(resolve_feed(Some("http://mirror.example/f"), None, false, false), None);
        assert_eq!(resolve_feed(None, Some(&url("http://public.zemires.io/latest.json")), true, false), None);
        assert_eq!(resolve_feed(None, None, true, false), None);
    }

    #[test]
    fn local_builds_do_not_use_the_shipped_feed() {
        let shipped = url("https://public.zemires.io/pwshCommander-releases/win-x64/latest.json");
        assert_eq!(resolve_feed(None, Some(&shipped), true, true), None);
        assert_eq!(resolve_feed(None, Some(&shipped), false, true), None);
        assert_eq!(resolve_feed(Some("https://evil.example/f"), Some(&shipped), true, true), None);
        // Only a feed named in PWSHCMD_UPDATE_URL, for testing the updater.
        assert_eq!(
            resolve_feed(Some("http://127.0.0.1:8123/feed"), Some(&shipped), true, true),
            Some(url("http://127.0.0.1:8123/feed/latest.json"))
        );
        assert!(is_dev_version("0.0.0-dev"));
        assert!(!is_dev_version("0.0.0-ci.42"));
        assert!(!is_dev_version("0.10.0"));
        assert!(!is_dev_version("1.0.0-beta.1"));
    }

    #[test]
    fn states_serialize_as_the_page_expects() {
        let j = |s: UpdateState| serde_json::to_string(&s).unwrap();
        assert_eq!(j(UpdateState::Disabled), r#"{"status":"disabled"}"#);
        assert_eq!(
            j(UpdateState::Available { version: "1.2.3".into() }),
            r#"{"status":"available","version":"1.2.3"}"#
        );
        assert_eq!(
            j(UpdateState::Downloading { version: "1.2.3".into(), percent: 40 }),
            r#"{"status":"downloading","version":"1.2.3","percent":40}"#
        );
        assert_eq!(j(UpdateState::Error { message: "offline".into() }), r#"{"status":"error","message":"offline"}"#);
    }

    #[test]
    fn percents() {
        assert_eq!(percent(0, None), 0);
        assert_eq!(percent(50, Some(200)), 25);
        assert_eq!(percent(300, Some(200)), 100);
        assert_eq!(percent(5, Some(0)), 0);
    }
}
