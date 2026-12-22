// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! One hosted pwsh: a ConPTY running pwsh.exe plus the named-pipe server its bridge connects back to.
//! A port of tests/session.ts (the Electron build's session); the protocol is src/shared/protocol.ts (newline-delimited JSON).
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::NamedPipeServer;
use tokio::sync::{mpsc, oneshot, watch};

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

type Reply = Result<Value, String>;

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
    closed: AtomicBool,
    shutdown: watch::Sender<bool>,
    on_event: EventFn,
    start_command: Option<String>,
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
            closed: AtomicBool::new(false),
            shutdown,
            on_event,
            start_command: opts.start_command.clone(),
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
        Ok(session)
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
        let Ok(msg) = serde_json::from_str::<Value>(line) else { return true };
        {
            let mut c = self.conn.lock().unwrap();
            if c.id != id {
                return false;
            }
            if !c.verified {
                let ours = msg["t"] == "hello" && msg["pid"].as_u64() == Some(self.pid() as u64) && self.pid() != 0;
                if !ours {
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
                    Err(msg["error"].as_str().unwrap_or("bridge error").to_string())
                };
                let _ = p.send(reply);
            }
            return true;
        }
        if msg["t"] == "hello" {
            let first = !self.ready.swap(true, Ordering::SeqCst);
            // Queued in the main lane: it runs at the first prompt, after the profile and the plugins.
            if let (true, Some(cmd)) = (first, self.start_command.clone()) {
                let s = self.clone();
                tokio::spawn(async move {
                    let _ = s.request("run", json!({ "kind": "typed", "script": cmd })).await;
                });
            }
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
        self.ready.store(false, Ordering::SeqCst);
        self.reject_all("bridge disconnected");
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
    pub async fn request(&self, op: &str, args: Value) -> Reply {
        if self.closed.load(Ordering::SeqCst) {
            return Err("session closed".into());
        }
        let id = (self.seq.fetch_add(1, Ordering::SeqCst) + 1).to_string();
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
            None => rx.await.unwrap_or_else(|_| Err("session closed".into())),
            Some(d) => match tokio::time::timeout(d, rx).await {
                Ok(r) => r.unwrap_or_else(|_| Err("session closed".into())),
                Err(_) => {
                    self.pending.lock().unwrap().remove(&id);
                    Err(format!("{op}: no answer from pwsh within {} s", d.as_secs()))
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

    fn reject_all(&self, reason: &str) {
        let all: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, p) in all {
            let _ = p.send(Err(reason.to_string()));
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
        self.reject_all("session closed");
        self.conn.lock().unwrap().tx = None;
        let _ = self.shutdown.send(true);
        let p = self.pty.lock().unwrap().take()?;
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
