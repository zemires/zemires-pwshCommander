// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! One hosted pwsh: a ConPTY running pwsh.exe plus the named-pipe server its bridge connects back to.
//! A port of tests/session.ts (the Electron build's session); the protocol is src/shared/protocol.ts (newline-delimited JSON).
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::NamedPipeServer;
use tokio::sync::{mpsc, oneshot, watch};

use crate::applog::{self, Fail, Level};
use crate::pipe;
use crate::pty::{Pty, PtySpec};

pub type DataFn = Arc<dyn Fn(String) + Send + Sync>;
pub type EventFn = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Default, Clone)]
pub struct SessionOptions {
    pub cols: u16,
    pub rows: u16,
    pub cwd: PathBuf,
    /// Folder holding init.ps1 and PwshCommander.Bridge.dll.
    pub bridge_dir: PathBuf,
    /// Default: pwsh.exe.
    pub shell: Option<String>,
    pub keys_path: Option<String>,
    pub keys_migrated: Option<String>,
    pub app_version: Option<String>,
    pub plugins_path: Option<String>,
    pub shipped_plugins_path: Option<String>,
    pub disabled_plugins: Vec<String>,
    /// The user's Markdown describers (explain viewer); None = none.
    pub describers_path: Option<String>,
    /// Typed once the bridge said hello (New-PcSession).
    pub start_command: Option<String>,
    /// A conpty.dll with OpenConsole.exe next to it (node-pty's useConptyDll); None = kernel32's ConPTY.
    pub conpty_dll: Option<PathBuf>,
    /// The session's number in the log.
    pub log_id: u32,
}

/// How long a request may take; None waits for ever (REQUEST_TIMEOUTS in session.ts).
pub fn request_timeout(op: &str) -> Option<Duration> {
    let secs = match op {
        "run" | "dialogOk" | "cd" | "shellMenu" => return None,
        "list" | "find" | "describe" => 120,
        "findBytes" => 15,
        "read" | "agentCaps" | "checkScript" | "thumbs" => 60,
        "media" => 300,
        "dirSize" => 30 * 60,
        _ => 30,
    };
    Some(Duration::from_secs(secs))
}

type Reply = Result<Value, Fail>;

#[derive(Default)]
struct Conn {
    /// Counts connections, so a closing old one does not reset a newer one.
    id: u64,
    tx: Option<mpsc::UnboundedSender<String>>,
    /// Its hello came from the pwsh we started; until then messages wait in the outbox.
    verified: bool,
    outbox: Vec<String>,
}

pub struct PwshSession {
    pipe_name: String,
    pid: AtomicU32,
    pty: Mutex<Option<Pty>>,
    pending: Mutex<HashMap<String, oneshot::Sender<Reply>>>,
    seq: AtomicU64,
    conn: Mutex<Conn>,
    ready: AtomicBool,
    greeted: AtomicBool,
    closed: AtomicBool,
    shutdown: watch::Sender<bool>,
    on_event: EventFn,
    start_command: Option<String>,
    log_id: u32,
    started: Instant,
    /// The shipped plugins' names, for the log (applog::bridge_records).
    shipped: Mutex<BTreeSet<String>>,
}

impl PwshSession {
    /// Creates the pipe, then starts pwsh. Events: every bridge event as JSON, plus {t:'exit', code}.
    pub async fn start(opts: SessionOptions, on_data: DataFn, on_event: EventFn) -> Result<Arc<PwshSession>, String> {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
        let pipe_name = format!("pwshcmd-{}-{:08x}", std::process::id(), nanos ^ rand_bits());
        let mut clients = pipe::listen(&pipe_name).map_err(|e| format!("pipe: {e}"))?;
        let (shutdown, mut stop) = watch::channel(false);
        let session = Arc::new(PwshSession {
            pipe_name: pipe_name.clone(),
            pid: AtomicU32::new(0),
            pty: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(0),
            conn: Mutex::new(Conn::default()),
            ready: AtomicBool::new(false),
            greeted: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            shutdown,
            on_event,
            start_command: opts.start_command.clone(),
            log_id: opts.log_id,
            started: Instant::now(),
            shipped: Mutex::default(),
        });

        let weak = Arc::downgrade(&session);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    c = clients.recv() => match (c, weak.upgrade()) {
                        (Some(c), Some(s)) => s.accept(c),
                        _ => break,
                    },
                    _ = stop.changed() => break,
                }
            }
        });

        let init = opts.bridge_dir.join("init.ps1").display().to_string().replace('\'', "''");
        let env = vec![
            ("PWSHCMD_PIPE".into(), pipe_name),
            ("PWSHCMD_KEYS".into(), opts.keys_path.unwrap_or_default()),
            ("PWSHCMD_KEYS_MIGRATED".into(), opts.keys_migrated.unwrap_or_default()),
            ("PWSHCMD_VERSION".into(), opts.app_version.unwrap_or_default()),
            ("PWSHCMD_PLUGINS".into(), opts.plugins_path.unwrap_or_default()),
            ("PWSHCMD_SHIPPED_PLUGINS".into(), opts.shipped_plugins_path.unwrap_or_default()),
            ("PWSHCMD_DESCRIBERS".into(), opts.describers_path.unwrap_or_default()),
            // Plugin names are letters, digits, '.', '_' and '-', so '|' never occurs in one.
            ("PWSHCMD_DISABLED_PLUGINS".into(), opts.disabled_plugins.join("|")),
            ("TERM_PROGRAM".into(), "pwshCommander".into()),
            // For the administrator helper's own log (Admin.cs); the level when the session started.
            ("PWSHCMD_LOG".into(), if applog::enabled(Level::Error) { "" } else { "off" }.into()),
        ];
        let spec = PtySpec {
            program: opts.shell.unwrap_or_else(|| "pwsh.exe".into()),
            args: vec!["-NoLogo".into(), "-NoExit".into(), "-Command".into(), format!(". '{init}'")],
            cwd: opts.cwd,
            env,
            cols: opts.cols,
            rows: opts.rows,
            conpty_dll: opts.conpty_dll,
        };
        let weak: Weak<PwshSession> = Arc::downgrade(&session);
        let pty = Pty::spawn(spec, move |d| on_data(d), move |code| {
            if let Some(s) = weak.upgrade() {
                // Not after closing the tab, which ends pwsh on purpose. "exit" typed at the prompt gives code 0.
                if !s.closed.load(Ordering::SeqCst) {
                    let ready = s.ever_ready();
                    let level = if code == 0 && ready { Level::Info } else { Level::Error };
                    s.log(level, "pwsh_exit", vec![("code", code.into()), ("ready", ready.into())]);
                }
                (s.on_event)(json!({ "t": "exit", "code": code }));
                s.dispose();
            }
        });
        let pty = match pty {
            Ok(p) => p,
            Err(e) => {
                session.dispose();
                return Err(e);
            }
        };
        session.pid.store(pty.pid(), Ordering::SeqCst);
        *session.pty.lock().unwrap() = Some(pty);
        session.log(Level::Info, "session_open", vec![]);
        Ok(session)
    }

    fn log(&self, level: Level, event: &'static str, mut fields: Vec<(&'static str, applog::Val)>) {
        fields.insert(0, ("session", self.log_id.into()));
        applog::log(level, event, fields);
    }

    /// Whether the bridge ever said hello (is_ready ends when it disconnects).
    fn ever_ready(&self) -> bool {
        self.greeted.load(Ordering::SeqCst)
    }

    pub fn pid(&self) -> u32 {
        self.pid.load(Ordering::SeqCst)
    }

    pub fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }

    /// A new client on the pipe: only one at a time, and it must say hello with our pwsh's pid.
    fn accept(self: Arc<Self>, client: NamedPipeServer) {
        let (reader, mut writer) = tokio::io::split(client);
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let id = {
            let mut c = self.conn.lock().unwrap();
            if c.tx.is_some() {
                return; // dropping the client closes it
            }
            c.id += 1;
            c.tx = Some(tx);
            c.verified = false;
            c.id
        };
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        let weak = Arc::downgrade(&self);
        drop(self);
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Some(s) = weak.upgrade() else { return };
                if !s.on_line(id, &line) {
                    break;
                }
            }
            if let Some(s) = weak.upgrade() {
                s.disconnected(id);
            }
        });
    }

    /// Handles one message; false drops the connection.
    fn on_line(self: &Arc<Self>, id: u64, line: &str) -> bool {
        if line.is_empty() {
            return true;
        }
        let Ok(msg) = serde_json::from_str::<Value>(line) else {
            self.log(Level::Warn, "pipe_bad_message", vec![("bytes", line.len().into())]);
            return true;
        };
        {
            let mut c = self.conn.lock().unwrap();
            if c.id != id {
                return false;
            }
            if !c.verified {
                let ours = msg["t"] == "hello" && msg["pid"].as_u64() == Some(self.pid() as u64) && self.pid() != 0;
                if !ours {
                    self.log(Level::Warn, "pipe_refused", vec![("hello", (msg["t"] == "hello").into())]);
                    return false;
                }
                c.verified = true;
                let outbox = std::mem::take(&mut c.outbox);
                if let Some(tx) = &c.tx {
                    for l in outbox {
                        let _ = tx.send(l);
                    }
                }
            }
        }
        if msg["t"] == "res" {
            let key = msg["id"].as_str().map(str::to_string).unwrap_or_else(|| msg["id"].to_string());
            if let Some(p) = self.pending.lock().unwrap().remove(&key) {
                let reply = if msg["ok"] == true {
                    Ok(msg.get("data").cloned().unwrap_or(Value::Null))
                } else {
                    Err(Fail {
                        message: msg["error"].as_str().unwrap_or("bridge error").to_string(),
                        why: "bridge",
                        kind: msg["errorType"].as_str().map(str::to_string),
                        code: msg["errorCode"].as_i64(),
                    })
                };
                let _ = p.send(reply);
            }
            return true;
        }
        if msg["t"] == "hello" {
            let first = !self.ready.swap(true, Ordering::SeqCst);
            if self.greeted.swap(true, Ordering::SeqCst) {
                self.log(Level::Debug, "bridge_reconnected", vec![]);
            } else {
                let pwsh = applog::version(msg["psVersion"].as_str().unwrap_or(""));
                self.log(Level::Info, "session_ready", vec![("ms", self.started.elapsed().into()), ("pwsh", pwsh)]);
            }
            // Queued in the main lane: it runs at the first prompt, after the profile and the plugins.
            if let (true, Some(cmd)) = (first, self.start_command.clone()) {
                let s = self.clone();
                tokio::spawn(async move {
                    let _ = s.request("run", json!({ "kind": "typed", "script": cmd })).await;
                });
            }
        }
        for r in applog::bridge_records(self.log_id, &msg, &self.shipped) {
            applog::write(r);
        }
        (self.on_event)(msg);
        true
    }

    fn disconnected(&self, id: u64) {
        {
            let mut c = self.conn.lock().unwrap();
            if c.id != id {
                return;
            }
            c.tx = None;
            c.verified = false;
        }
        // A connection that never said hello was refused, and closing the session ends the connection.
        if self.ready.swap(false, Ordering::SeqCst) && !self.closed.load(Ordering::SeqCst) {
            self.log(Level::Warn, "bridge_disconnected", vec![("pending", self.pending.lock().unwrap().len().into())]);
        }
        self.reject_all("disconnected", "bridge disconnected");
    }

    fn send(&self, msg: &Value) {
        let line = format!("{msg}\n");
        let mut c = self.conn.lock().unwrap();
        match (&c.tx, c.verified) {
            (Some(tx), true) => {
                let _ = tx.send(line);
            }
            _ => c.outbox.push(line),
        }
    }

    /// Sends a request ({t:'req', id, op, ...args}) and waits for its reply, the op's timeout, or the
    /// connection closing.
    pub async fn request(&self, op: &str, args: Value) -> Result<Value, String> {
        let id = (self.seq.fetch_add(1, Ordering::SeqCst) + 1).to_string();
        let at = Instant::now();
        let r = self.exchange(op, args, id.clone()).await;
        applog::write(applog::request_record(self.log_id, op, &id, at.elapsed(), r.as_ref()));
        r.map_err(|f| f.message)
    }

    async fn exchange(&self, op: &str, args: Value, id: String) -> Reply {
        let closed = || Err(Fail::new("closed", "session closed"));
        if self.closed.load(Ordering::SeqCst) {
            return closed();
        }
        let mut msg = json!({ "t": "req", "id": id, "op": op });
        if let Value::Object(a) = args {
            for (k, v) in a {
                msg[k] = v;
            }
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        self.send(&msg);
        match request_timeout(op) {
            None => rx.await.unwrap_or_else(|_| closed()),
            Some(d) => match tokio::time::timeout(d, rx).await {
                Ok(r) => r.unwrap_or_else(|_| closed()),
                Err(_) => {
                    self.pending.lock().unwrap().remove(&id);
                    Err(Fail::new("timeout", format!("{op}: no answer from pwsh within {} s", d.as_secs())))
                }
            },
        }
    }

    /// A message with no reply ({t:'sel'}, an overwrite answer…).
    pub fn notify(&self, msg: Value) {
        self.send(&msg);
    }

    pub fn write(&self, data: &str) {
        if let Some(p) = self.pty.lock().unwrap().as_ref() {
            p.write(data);
        }
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        if let Some(p) = self.pty.lock().unwrap().as_ref() {
            p.resize(cols, rows);
        }
    }

    fn reject_all(&self, why: &'static str, reason: &str) {
        let all: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, p) in all {
            let _ = p.send(Err(Fail::new(why, reason)));
        }
    }

    pub fn dispose(&self) {
        if let Some(p) = self.close() {
            // Closing the pseudo console waits for its output to drain: not on the caller's thread.
            std::thread::spawn(move || drop(p));
        }
    }

    /// Ends the session and waits (up to `ms`) until pwsh and its console host are gone, so their files
    /// (the bridge dll pwsh loaded, OpenConsole.exe) can be replaced: before installing an update. Blocks.
    pub fn dispose_and_wait(&self, ms: u32) {
        if let Some(p) = self.close() {
            p.wait_exit(ms);
            // Closes the pseudo console, which ends OpenConsole.
            drop(p);
        }
    }

    fn close(&self) -> Option<Pty> {
        if self.closed.swap(true, Ordering::SeqCst) {
            return None;
        }
        self.reject_all("closed", "session closed");
        self.conn.lock().unwrap().tx = None;
        let _ = self.shutdown.send(true);
        let p = self.pty.lock().unwrap().take()?;
        self.log(Level::Info, "session_closed", vec![]);
        p.kill();
        Some(p)
    }
}

impl Drop for PwshSession {
    fn drop(&mut self) {
        self.dispose();
    }
}

/// A few bits that differ between sessions started in the same nanosecond.
fn rand_bits() -> u32 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(0);
    h.finish() as u32
}
