// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The window's pwsh sessions (terminal tabs) and the commands the renderer calls for them
//! (the Electron build's main process: createSession, IPC.start … IPC.dialogRequest).
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Value, json};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::applog::{self, Level, checked};
use crate::files::Files;
use crate::guard;
use crate::search::{self, host::SearchHost};
use crate::session::{PwshSession, SessionOptions};

/// The ops the renderer may send (the Electron build's RENDERER_OPS).
pub const RENDERER_OPS: [&str; 24] = [
    "list", "drives", "read", "readRange", "dirSize", "run", "cd", "media", "jobStop", "clipboard", "find", "help", "agentCaps", "checkScript",
    "hotlistFolders", "hotlistItems", "fonts", "shortcut", "thumbs", "imageInfo", "findBytes", "describe", "usage", "folderTags",
];

/// How long terminal output is gathered before it goes to the page (well under one frame).
const COALESCE_MS: u64 = 4;

#[derive(Clone, Serialize)]
pub struct PtyChunk {
    id: u32,
    data: String,
}

#[derive(Clone, Serialize)]
pub struct SessionEvent {
    id: u32,
    e: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartReply {
    home: String,
    config_path: String,
    id: u32,
}

struct Entry {
    session: Arc<PwshSession>,
    /// Cleared when the tab is closed on purpose: its output and exit are not forwarded any more.
    alive: Arc<AtomicBool>,
}

#[derive(Default)]
struct Inner {
    map: HashMap<u32, Entry>,
    active: u32,
    next: u32,
    out: Option<Channel<PtyChunk>>,
    events: Option<Channel<SessionEvent>>,
}

#[derive(Default)]
pub struct Sessions {
    inner: Mutex<Inner>,
}

impl Sessions {
    pub(crate) fn get(&self, id: u32) -> Option<Arc<PwshSession>> {
        self.inner.lock().unwrap().map.get(&id).map(|e| e.session.clone())
    }

    pub(crate) fn active(&self) -> Option<Arc<PwshSession>> {
        self.active_with_id().map(|(_, s)| s)
    }

    /// The active session and its id.
    pub(crate) fn active_with_id(&self) -> Option<(u32, Arc<PwshSession>)> {
        let i = self.inner.lock().unwrap();
        i.map.get(&i.active).map(|e| (i.active, e.session.clone()))
    }

    pub fn dispose_all(&self) {
        for e in self.take_all() {
            e.session.dispose();
        }
    }

    /// Ends every session and waits until their pwsh processes are gone (blocks; before an update).
    pub fn dispose_all_and_wait(&self, ms: u32) {
        for e in self.take_all() {
            e.session.dispose_and_wait(ms);
        }
    }

    fn take_all(&self) -> Vec<Entry> {
        let all: Vec<Entry> = self.inner.lock().unwrap().map.drain().map(|(_, e)| e).collect();
        for e in &all {
            e.alive.store(false, Ordering::SeqCst);
        }
        all
    }

    async fn create(&self, app: &AppHandle, cols: u16, rows: u16, cwd: &str, command: Option<String>) -> u32 {
        let (id, out, events) = {
            let mut i = self.inner.lock().unwrap();
            i.next += 1;
            (i.next, i.out.clone(), i.events.clone())
        };
        let alive = Arc::new(AtomicBool::new(true));

        // One message per COALESCE_MS instead of one per read (Electron: one per setImmediate tick).
        let buffer = Arc::new(Mutex::new((String::new(), false)));
        let (a, o) = (alive.clone(), out.clone());
        let on_data = Arc::new(move |d: String| {
            let mut b = buffer.lock().unwrap();
            b.0.push_str(&d);
            if b.1 {
                return;
            }
            b.1 = true;
            let (buffer, a, o) = (buffer.clone(), a.clone(), o.clone());
            tauri::async_runtime::spawn(async move {
                // Each Channel message is a script evaluated in the page: gather a few ms of output first.
                tokio::time::sleep(std::time::Duration::from_millis(COALESCE_MS)).await;
                let data = {
                    let mut b = buffer.lock().unwrap();
                    b.1 = false;
                    std::mem::take(&mut b.0)
                };
                if let (true, Some(o)) = (a.load(Ordering::SeqCst), o) {
                    let _ = o.send(PtyChunk { id, data });
                }
            });
        });
        let (a, ev, handle) = (alive.clone(), events.clone(), app.clone());
        let on_event = Arc::new(move |e: Value| {
            if !a.load(Ordering::SeqCst) {
                return;
            }
            if e["t"] == "indexAsk" {
                return answer_index(&handle, id, e, ev.clone());
            }
            let exit = e["t"] == "exit";
            if let Some(ev) = &ev {
                let _ = ev.send(SessionEvent { id, e });
            }
            if exit {
                handle.state::<Sessions>().inner.lock().unwrap().map.remove(&id);
            }
        });

        let resources = plain_path(app.path().resource_dir().unwrap_or_default());
        let conpty = resources.join("conpty").join("conpty.dll");
        let files = app.state::<Files>();
        let opts = SessionOptions {
            cols,
            rows,
            cwd: start_dir(cwd),
            bridge_dir: resources.join("bridge"),
            // Created from the template when missing (ensureKeysFile); never from text the page sends.
            keys_path: Some(files.ensure_keys().display().to_string()),
            keys_migrated: files.take_keys_migrated(),
            app_version: Some(app.package_info().version.to_string()),
            plugins_path: Some(files.plugins_dir().display().to_string()),
            shipped_plugins_path: Some(resources.join("plugins").display().to_string()),
            disabled_plugins: files.disabled_plugins(),
            describers_path: Some(files.describers_dir().display().to_string()),
            // node-pty's conpty.dll when bundled (tauri.conf.json), else Windows' own ConPTY.
            conpty_dll: conpty.exists().then_some(conpty),
            start_command: command,
            log_id: id,
            ..Default::default()
        };
        match PwshSession::start(opts, on_data, on_event).await {
            Ok(session) => {
                let mut i = self.inner.lock().unwrap();
                i.map.insert(id, Entry { session, alive });
                if !i.map.contains_key(&i.active) {
                    i.active = id;
                }
            }
            Err(e) => {
                let mut f = vec![("session", id.into()), ("stage", start_stage(&e).into())];
                f.extend(applog::code_in(&e).map(|c| ("code", c)));
                applog::log(Level::Error, "session_start_failed", f);
                if let Some(o) = out {
                    let _ = o.send(PtyChunk { id, data: format!("\r\n\x1b[31mFailed to start pwsh: {e}\x1b[0m\r\n") });
                }
            }
        }
        id
    }
}

/// Answers an index cmdlet of session `id` (search::index_op), and tells the page which folder is indexed now.
fn answer_index(app: &AppHandle, id: u32, e: Value, page: Option<Channel<SessionEvent>>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let host = app.state::<SearchHost>().inner().clone();
        let op = e["op"].as_str().unwrap_or_default().to_string();
        let (o, path) = (op.clone(), e["path"].as_str().map(str::to_string));
        let r = tauri::async_runtime::spawn_blocking(move || search::index_op(&host, &o, path.as_deref())).await.unwrap_or_else(|e| Err(e.to_string()));
        if let (Ok(i), "start" | "stop", Some(page)) = (&r, op.as_str(), page) {
            let _ = page.send(SessionEvent { id, e: json!({ "t": "index", "root": i.as_ref().map(|i| &i.root) }) });
        }
        let answer = match r {
            Ok(i) => json!({ "ask": e["ask"], "index": i }),
            Err(error) => json!({ "ask": e["ask"], "error": error }),
        };
        if let Some(s) = app.state::<Sessions>().get(id) {
            let _ = s.request("index", answer).await;
        }
    });
}

/// Where starting a session failed, from its error text (session.rs, pty.rs), for the log.
fn start_stage(e: &str) -> &'static str {
    if e.starts_with("pipe: ") {
        "pipe"
    } else if ["loading ConPTY", "CreatePseudoConsole", "CreatePipe", "InitializeProcThreadAttributeList", "UpdateProcThreadAttribute"].iter().any(|p| e.starts_with(p)) {
        "conpty"
    } else {
        "pwsh"
    }
}

/// Tauri's resource_dir() is a verbatim path (\\?\D:\…), in which Windows does not resolve `..`
/// (init.ps1 finds keys.ps1 as bridge\..\keys.ps1); pwsh gets the plain form.
pub fn plain_path(p: PathBuf) -> PathBuf {
    let s = p.display().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p
    }
}

fn home() -> PathBuf {
    std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\"))
}

/// cwd if it is an existing folder, else home.
fn start_dir(cwd: &str) -> PathBuf {
    let p = PathBuf::from(cwd);
    if !cwd.is_empty() && p.is_dir() { p } else { home() }
}

/// The first session (once per page load; a reload starts over).
#[tauri::command]
pub async fn start(
    app: AppHandle,
    state: State<'_, Sessions>,
    cols: u16,
    rows: u16,
    out: Channel<PtyChunk>,
    events: Channel<SessionEvent>,
) -> Result<StartReply, String> {
    let (cols, rows) = (checked("start", guard::cells(cols))?, checked("start", guard::cells(rows))?);
    state.dispose_all();
    {
        let mut i = state.inner.lock().unwrap();
        i.out = Some(out);
        i.events = Some(events);
    }
    let home = home().display().to_string();
    let id = state.create(&app, cols, rows, &home, None).await;
    state.inner.lock().unwrap().active = id;
    let config_path = app.state::<Files>().config_path().display().to_string();
    Ok(StartReply { home, config_path, id })
}

#[tauri::command]
pub async fn session_new(app: AppHandle, state: State<'_, Sessions>, cols: u16, rows: u16, cwd: String, command: Option<String>) -> Result<u32, String> {
    let (cols, rows) = (checked("session_new", guard::cells(cols))?, checked("session_new", guard::cells(rows))?);
    if command.as_ref().is_some_and(|c| c.len() > 32_768) {
        return Err("command too long".into());
    }
    Ok(state.create(&app, cols, rows, &cwd, command).await)
}

#[tauri::command]
pub async fn session_close(state: State<'_, Sessions>, id: u32) -> Result<(), String> {
    let e = state.inner.lock().unwrap().map.remove(&id);
    if let Some(e) = e {
        e.alive.store(false, Ordering::SeqCst);
        e.session.dispose();
    }
    Ok(())
}

#[tauri::command]
pub async fn session_activate(state: State<'_, Sessions>, id: u32) -> Result<(), String> {
    let mut i = state.inner.lock().unwrap();
    if i.map.contains_key(&id) {
        i.active = id;
        applog::log(Level::Debug, "session_active", vec![("session", id.into())]);
    }
    Ok(())
}

#[tauri::command]
pub async fn pty_write(state: State<'_, Sessions>, id: u32, data: String) -> Result<(), String> {
    if let Some(s) = state.get(id) {
        // A blocked console input must not hold up the runtime.
        tauri::async_runtime::spawn_blocking(move || s.write(&data)).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn pty_resize(state: State<'_, Sessions>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let (cols, rows) = (checked("pty_resize", guard::cells(cols))?, checked("pty_resize", guard::cells(rows))?);
    if let Some(s) = state.get(id) {
        s.resize(cols, rows);
    }
    Ok(())
}

/// To the active session, or to the one named (an action that waited for its own terminal tab).
#[tauri::command]
pub async fn bridge_request(state: State<'_, Sessions>, op: String, args: Value, session: Option<u32>) -> Result<Value, String> {
    if !RENDERER_OPS.contains(&op.as_str()) {
        return checked("bridge_request", Err(format!("Bridge op not allowed: {op}")));
    }
    if !args.is_object() {
        return checked("bridge_request", Err("arguments must be an object".into()));
    }
    let args = if op == "run" { checked("bridge_request", guard::run_args(&args))? } else { args };
    let s = match session {
        Some(id) => state.get(id).ok_or("That terminal tab was closed")?,
        None => state.active().ok_or("No session")?,
    };
    s.request(&op, args).await
}

#[tauri::command]
pub async fn set_selection(state: State<'_, Sessions>, active: Value, other: Value) -> Result<(), String> {
    let (active, other) = (checked("set_selection", guard::panel_snapshot(&active))?, checked("set_selection", guard::panel_snapshot(&other))?);
    if let Some(s) = state.active() {
        s.notify(json!({ "t": "sel", "active": active, "other": other }));
    }
    Ok(())
}

/// Goes to the session that asked, which may not be the active one.
#[tauri::command]
pub async fn overwrite_answer(state: State<'_, Sessions>, id: u32, ask: String, answer: String) -> Result<(), String> {
    let (ask, answer) = (checked("overwrite_answer", guard::ask_id(&ask))?, checked("overwrite_answer", guard::overwrite_answer(&answer))?);
    let Some(s) = state.get(id) else { return Ok(()) };
    s.request("overwrite", json!({ "ask": ask, "answer": answer })).await.map(|_| ())
}

/// A plugin form's preview, OK or close, to the session that showed it.
#[tauri::command]
pub async fn dialog_request(state: State<'_, Sessions>, id: u32, op: String, args: Value) -> Result<Value, String> {
    if !["dialogPreview", "dialogOk", "dialogClose"].contains(&op.as_str()) {
        return checked("dialog_request", Err(format!("Dialog op not allowed: {op}")));
    }
    let args = checked("dialog_request", guard::dialog_args(&args))?;
    let s = state.get(id).ok_or("That terminal tab was closed")?;
    match op.as_str() {
        "dialogClose" => s.request("dialogClose", json!({ "dialog": args["dialog"] })).await,
        "dialogPreview" => s.request("dialogPreview", json!({ "dialog": args["dialog"], "values": args["values"] })).await,
        // With the selection and the folder it was answered in, when the page sent them.
        _ => s.request("dialogOk", args).await,
    }
}

#[cfg(test)]
mod tests {
    use super::{plain_path, start_stage};
    use std::path::PathBuf;

    #[test]
    fn names_the_stage_a_start_failed_at() {
        assert_eq!(start_stage("pipe: Access is denied. (os error 5)"), "pipe");
        assert_eq!(start_stage("CreatePseudoConsole: HRESULT(0x80070057)"), "conpty");
        assert_eq!(start_stage(r"C:\x\pwsh.exe: not found (0x80070002)"), "pwsh");
    }

    #[test]
    fn strips_the_verbatim_prefix() {
        assert_eq!(plain_path(PathBuf::from(r"\\?\D:\a\b")), PathBuf::from(r"D:\a\b"));
        assert_eq!(plain_path(PathBuf::from(r"\\?\UNC\srv\share\x")), PathBuf::from(r"\\srv\share\x"));
        assert_eq!(plain_path(PathBuf::from(r"C:\x")), PathBuf::from(r"C:\x"));
    }
}
