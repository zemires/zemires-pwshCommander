// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The app's side of the search helper (`worker.rs`): starts it with the first query for a root, asks it one query at
//! a time, and ends it after IDLE without use, for another root, on Stop-PcFileIndex, and with the app. A
//! helper that died or does not answer is dropped with an error; the next query starts a new one.
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use super::history::{History, Opened, Stamp};
use super::place::{self, Kind};
use super::worker::{Open, Query, SWITCH};
use crate::applog::{self, Level, Val};

/// The index closes after this long without a query.
const IDLE: Duration = Duration::from_secs(10 * 60);
/// A query takes milliseconds; on a busy disk or a slow share the start may take longer.
const ANSWER: Duration = Duration::from_secs(30);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// What to search for (`worker::Query`).
#[derive(Clone, Default)]
pub struct Ask {
    pub text: String,
    pub limit: usize,
    pub rescan: bool,
    pub budget: Option<u64>,
    pub definitions: bool,
}

struct Helper {
    root: String,
    child: Child,
    input: ChildStdin,
    output: Receiver<String>,
    next: u64,
    used: Instant,
    started: Instant,
    ready: bool,
    /// The history the helper has; None: it was not sent one.
    history: Option<Stamp>,
    kind: Kind,
}

/// The open index, for the cmdlets (bridge/PwshCommander.Bridge/FileIndexCmdlets.cs).
#[derive(Clone, Debug, Serialize)]
pub struct Info {
    pub root: String,
    pub kind: Kind,
    pub files: u64,
    pub busy: bool,
    /// Text can be searched fast.
    pub text: bool,
    /// Seconds since the last use.
    pub unused: f64,
}

impl Helper {
    fn start(exe: &PathBuf, root: &str) -> Result<Helper, String> {
        let folder = place::folder(root)?;
        let kind = place::place(root)?.kind;
        let mut child = Command::new(exe)
            .arg(SWITCH)
            // Not the indexed folder, nor whatever the app was started in: a process keeps its folder from being renamed.
            .current_dir(exe.parent().map(PathBuf::from).unwrap_or_else(std::env::temp_dir))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| {
                applog::log(Level::Error, "search_failed", [vec![("step", Val::from("start"))], applog::io_error(&e)].concat());
                format!("The search helper could not start: {e}")
            })?;
        let (Some(input), Some(out)) = (child.stdin.take(), child.stdout.take()) else {
            return Err("The search helper has no pipes".into());
        };
        let (tx, output) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let now = Instant::now();
        let mut h = Helper { root: root.into(), child, input, output, next: 0, used: now, started: now, ready: false, history: None, kind };
        // Decided here, not by the page: in a cloud folder no file may be opened.
        let open = Open { root: folder.display().to_string(), names: place::is_cloud(&folder) };
        h.send(&serde_json::to_string(&open).map_err(|e| e.to_string())?)?;
        applog::log(Level::Info, "search_open", vec![("names", open.names.into())]);
        Ok(h)
    }

    fn send(&mut self, line: &str) -> Result<(), String> {
        writeln!(self.input, "{line}").and_then(|()| self.input.flush()).map_err(|_| "The search helper ended".to_string())
    }

    fn query(&mut self, ask: &Ask, opened: Option<Vec<Opened>>) -> Result<Value, String> {
        self.next += 1;
        self.used = Instant::now();
        let Ask { text, limit, rescan, budget, definitions } = ask.clone();
        let q = Query { id: self.next, text, limit, rescan, budget, definitions, opened };
        self.send(&serde_json::to_string(&q).map_err(|e| e.to_string())?)?;
        let line = self.output.recv_timeout(ANSWER).map_err(|e| match e {
            RecvTimeoutError::Timeout => "The search helper does not answer".to_string(),
            RecvTimeoutError::Disconnected => "The search helper ended".to_string(),
        })?;
        let v: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
        if let Some(e) = v["error"].as_str() {
            return Err(e.to_string());
        }
        if !self.ready && v["busy"] == false {
            self.ready = true;
            applog::log(Level::Info, "search_ready", vec![("files", v["files"].as_u64().unwrap_or(0).into()), ("ms", self.started.elapsed().into())]);
        }
        Ok(v)
    }
}

impl Drop for Helper {
    /// Ends the process and waits for it: only then is the root free to be renamed.
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Inner {
    exe: PathBuf,
    idle: Duration,
    history: History,
    helper: Mutex<Option<Helper>>,
}

#[derive(Clone)]
pub struct SearchHost(Arc<Inner>);

impl SearchHost {
    pub fn from_env() -> SearchHost {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        SearchHost::new(std::env::current_exe().unwrap_or_default(), IDLE, local.join("pwshCommander").join("opened.json"))
    }

    /// `exe`: the program that is the helper with SWITCH (the tests' own is not); `history`: the file for it.
    pub fn new(exe: PathBuf, idle: Duration, history: PathBuf) -> SearchHost {
        SearchHost(Arc::new(Inner { exe, idle, history: History::new(history), helper: Mutex::default() }))
    }

    pub fn history(&self) -> &History {
        &self.0.history
    }

    fn helper(&self) -> MutexGuard<'_, Option<Helper>> {
        self.0.helper.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Searches below `root`. The reply's `started` says that this opened the index.
    pub fn query(&self, root: &str, ask: &Ask) -> Result<Value, String> {
        let mut slot = self.helper();
        let started = self.open(&mut slot, root)?;
        let mut v = self.ask(&mut slot, ask)?;
        if started {
            v["started"] = true.into();
        }
        Ok(v)
    }

    /// Makes `root` the open index; whether that started it.
    fn open(&self, slot: &mut Option<Helper>, root: &str) -> Result<bool, String> {
        if slot.as_ref().is_some_and(|h| h.root != root) {
            close(slot, "other-root");
        }
        if slot.is_some() {
            return Ok(false);
        }
        *slot = Some(Helper::start(&self.0.exe, root)?);
        self.watch_idle();
        Ok(true)
    }

    fn ask(&self, slot: &mut Option<Helper>, ask: &Ask) -> Result<Value, String> {
        let helper = slot.as_mut().ok_or("No search helper")?;
        // Also changed by another window's app, or cleared.
        let stamp = self.0.history.stamp();
        let opened = (helper.history != Some(stamp)).then(|| self.0.history.below(Path::new(&helper.root)));
        helper.history = Some(stamp);
        let r = helper.query(ask, opened);
        if r.is_err() {
            *slot = None;
            applog::log(Level::Warn, "search_failed", vec![("step", "query".into())]);
        }
        r
    }

    fn info_of(&self, slot: &mut Option<Helper>, rescan: bool) -> Result<Info, String> {
        let v = self.ask(slot, &Ask { limit: 1, rescan, ..Default::default() })?;
        let h = slot.as_ref().ok_or("No search helper")?;
        Ok(Info {
            root: h.root.clone(),
            kind: h.kind,
            files: v["files"].as_u64().unwrap_or(0),
            busy: v["busy"] != false,
            text: v["text"] == true,
            unused: h.used.elapsed().as_secs_f64(),
        })
    }

    /// The open index. Asking for it is no use: it closes as if nobody had asked.
    pub fn info(&self) -> Result<Option<Info>, String> {
        let mut slot = self.helper();
        let Some(used) = slot.as_ref().map(|h| h.used) else { return Ok(None) };
        let mut info = self.info_of(&mut slot, false)?;
        if let Some(h) = slot.as_mut() {
            h.used = used;
        }
        info.unused = used.elapsed().as_secs_f64();
        Ok(Some(info))
    }

    /// Opens the index of the folder `path`, or of the git work tree it is in.
    pub fn start(&self, path: &str) -> Result<Info, String> {
        let root = place::place(path)?.root;
        let mut slot = self.helper();
        self.open(&mut slot, &root)?;
        self.info_of(&mut slot, false)
    }

    /// Reads the open index's folder again.
    pub fn rescan(&self) -> Result<Info, String> {
        let mut slot = self.helper();
        if slot.is_none() {
            return Err("No index is open. Start-PcFileIndex opens one.".into());
        }
        self.info_of(&mut slot, true)
    }

    /// Closes the index: Windows refuses to rename or move an indexed work tree, and the folders above any watched one.
    pub fn stop(&self) {
        close(&mut self.helper(), "stopped");
    }
    /// The app ends.
    pub fn shutdown(&self) {
        close(&mut self.helper(), "exit");
    }

    /// The running helper's process id (tests).
    pub fn pid(&self) -> Option<u32> {
        self.helper().as_ref().map(|h| h.child.id())
    }

    /// One thread per helper started; it ends with its helper.
    fn watch_idle(&self) {
        let inner: Weak<Inner> = Arc::downgrade(&self.0);
        let idle = self.0.idle;
        let mut wait = idle;
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(wait);
                let Some(inner) = inner.upgrade() else { return };
                let host = SearchHost(inner);
                let mut slot = host.helper();
                let Some(h) = slot.as_ref() else { return };
                let unused = h.used.elapsed();
                if unused >= idle {
                    close(&mut slot, "idle");
                    return;
                }
                wait = idle - unused;
            }
        });
    }
}

fn close(slot: &mut Option<Helper>, why: &'static str) {
    if slot.take().is_some() {
        applog::log(Level::Info, "search_close", vec![("why", why.into())]);
    }
}
