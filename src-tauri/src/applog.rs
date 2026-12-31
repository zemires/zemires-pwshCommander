// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The app's log, for analysing errors: JSON lines in %LOCALAPPDATA%\pwshCommander\logs\app-YYYY-MM-DD.log (UTC),
//! at most MAX_BYTES a day, kept RETENTION_DAYS days (docs/architecture/logging.md lists the events).
//!
//! Nothing sensitive may reach it: no paths, file or user names, commands, terminal text, keys, URLs, and no
//! error messages (they quote all of these). So an event has a fixed name and its values are `Val`s, which can only
//! be made from numbers, booleans, text in this source code, and checked identifiers (`ident`, `version`); an
//! error is logged as its type and code. Do not add a way to log other text.
use std::collections::BTreeSet;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, mpsc};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use tauri::WebviewWindow;

/// Today's file and those of the 29 days before.
pub const RETENTION_DAYS: i64 = 30;
/// A day's file stops growing here; the last ERROR_RESERVE bytes are for errors only.
const MAX_BYTES: u64 = 10 * 1024 * 1024;
const ERROR_RESERVE: u64 = 1024 * 1024;
/// Records waiting for the writer thread; more are dropped (and counted), so logging never blocks the app.
const QUEUE: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Level {
    Off = 0,
    Error = 1,
    Warn = 2,
    Info = 3,
    Debug = 4,
}

impl Level {
    /// config.json's `logLevel` (LOG_LEVELS in src/shared/config.ts); anything else is the default, info.
    pub fn parse(v: Option<&Value>) -> Level {
        match v.and_then(Value::as_str) {
            Some("off") => Level::Off,
            Some("error") => Level::Error,
            Some("warn") => Level::Warn,
            Some("debug") => Level::Debug,
            _ => Level::Info,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Level::Off => "off",
            Level::Error => "error",
            Level::Warn => "warn",
            Level::Info => "info",
            Level::Debug => "debug",
        }
    }
}

/// A value that may be logged. The field is private: see the module's comment.
#[derive(Clone, Debug, PartialEq)]
pub struct Val(Value);

macro_rules! val_from {
    ($($t:ty),*) => { $(impl From<$t> for Val { fn from(v: $t) -> Val { Val(json!(v)) } })* };
}
val_from!(u16, u32, u64, i32, i64, usize, bool, &'static str);

impl From<Duration> for Val {
    /// Milliseconds.
    fn from(d: Duration) -> Val {
        Val(json!(d.as_millis() as u64))
    }
}

/// A name from our code: a bridge op, an action id, an enum's variant. Anything that is not a short identifier is
/// logged as "other". No hyphens: API keys have them. Text from outside needs `error_type` or `known`.
pub fn ident(s: &str) -> Val {
    let ok = s.len() <= 64 && s.starts_with(|c: char| c.is_ascii_alphabetic()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    Val(json!(if ok { s } else { "other" }))
}

/// The name of an exception or a JavaScript error: letters only, ending in Exception or Error.
pub fn error_type(s: &str) -> Val {
    let ok = s.len() <= 80
        && s.starts_with(|c: char| c.is_ascii_uppercase())
        && s.bytes().all(|b| b.is_ascii_alphabetic())
        && (s.ends_with("Exception") || s.ends_with("Error"));
    Val(json!(if ok { s } else { "other" }))
}

/// One of the values in `list`, else "other".
pub fn known(s: &str, list: &[&'static str]) -> Val {
    list.iter().find(|x| **x == s).copied().unwrap_or("other").into()
}

/// Where the bridge's own errors come from (Engine.SendLog).
const AREAS: [&str; 7] = ["message", "listing-pool", "decorations", "disk-usage", "skill", "admin-start", "admin-ended"];
/// What a script may throw that is no Error (typeof).
const THROWN: [&str; 4] = ["string", "object", "undefined", "number"];

/// A version number (7.5.4, 0.9.1-beta.2).
pub fn version(s: &str) -> Val {
    let ok = s.len() <= 40
        && s.starts_with(|c: char| c.is_ascii_digit())
        && s.contains('.')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'));
    Val(json!(if ok { s } else { "other" }))
}

/// An HRESULT or Win32 error code, in hex.
pub fn code(n: i64) -> Val {
    Val(json!(format!("0x{:08X}", n as u32)))
}

/// The code of an I/O error, without its message.
pub fn io_error(e: &io::Error) -> Vec<(&'static str, Val)> {
    let mut f = vec![("error", variant(&e.kind()))];
    if let Some(n) = e.raw_os_error() {
        f.push(("code", code(n.into())));
    }
    f
}

/// An error enum's variant, from its derived Debug text, without what the variant holds.
pub fn variant(e: &dyn std::fmt::Debug) -> Val {
    let text = format!("{e:?}");
    let end = text.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(text.len());
    ident(&text[..end])
}

/// The code windows::core::Error writes at the end of its text ("… (0x80070002)"), found in an error message.
pub fn code_in(text: &str) -> Option<Val> {
    text.match_indices("0x").find_map(|(i, _)| {
        let hex = text.get(i + 2..i + 10)?;
        u32::from_str_radix(hex, 16).ok().map(|n| code(n.into()))
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub level: Level,
    pub event: &'static str,
    pub fields: Vec<(&'static str, Val)>,
}

impl Record {
    pub fn new(level: Level, event: &'static str, fields: Vec<(&'static str, Val)>) -> Record {
        Record { level, event, fields }
    }

    /// One line of the file. `ms`: Unix time.
    fn line(&self, ms: u64) -> String {
        let mut o = Map::new();
        o.insert("ts".into(), json!(timestamp(ms)));
        o.insert("level".into(), json!(self.level.name()));
        o.insert("event".into(), json!(self.event));
        for (k, v) in &self.fields {
            o.insert((*k).into(), v.0.clone());
        }
        format!("{}\n", Value::Object(o))
    }
}

// ---- Time (UTC; std has no calendar) ----

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Days since 1970-01-01 as (year, month, day), and back (Howard Hinnant's algorithms).
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, doy - (153 * mp + 2) / 5 + 1)
}

fn days_of(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

const DAY_MS: u64 = 86_400_000;

fn timestamp(ms: u64) -> String {
    let (y, m, d) = civil((ms / DAY_MS) as i64);
    let t = ms % DAY_MS;
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", t / 3_600_000, t / 60_000 % 60, t / 1000 % 60, t % 1000)
}

const APP: &str = "app-";
/// The administrator helper's own log (AdminLog in Admin.cs), in %TEMP%\pwshCommander.
const ADMIN: &str = "admin-helper-";

fn file_name(day: i64) -> String {
    dated(APP, day)
}

fn dated(prefix: &str, day: i64) -> String {
    let (y, m, d) = civil(day);
    format!("{prefix}{y:04}-{m:02}-{d:02}.log")
}

/// The day of one of our files; None for any other name, which is never deleted.
fn file_day(prefix: &str, name: &str) -> Option<i64> {
    let date = name.strip_prefix(prefix)?.strip_suffix(".log")?;
    let p: Vec<i64> = date.split('-').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    let [y, m, d] = p[..] else { return None };
    let day = days_of(y, m, d);
    (dated(prefix, day) == name).then_some(day)
}

// ---- The file ----

/// Appends to the day's file, starts a new one on the next day and deletes those past the retention. Several
/// copies of the app may write the same file: every line is one append.
struct Writer {
    dir: PathBuf,
    day: i64,
    file: Option<File>,
    full: bool,
}

impl Writer {
    fn new(dir: PathBuf) -> Writer {
        Writer { dir, day: i64::MIN, file: None, full: false }
    }

    fn write(&mut self, r: &Record, ms: u64) {
        let day = (ms / DAY_MS) as i64;
        if day != self.day || self.file.is_none() {
            if day != self.day {
                self.full = false;
                prune(&self.dir, APP, day);
            }
            self.day = day;
            self.file = open(&self.dir, day).ok();
        }
        // A log that cannot be written has nowhere to say so: the app goes on without it.
        let Some(f) = &mut self.file else { return };
        let size = f.metadata().map(|m| m.len()).unwrap_or(0);
        let line = r.line(ms);
        let limit = if r.level == Level::Error { MAX_BYTES } else { MAX_BYTES - ERROR_RESERVE };
        if size + line.len() as u64 > limit {
            if !self.full {
                self.full = true;
                let note = Record::new(Level::Warn, "log_full", vec![]).line(ms);
                let _ = f.write_all(note.as_bytes());
            }
            return;
        }
        if f.write_all(line.as_bytes()).is_err() {
            self.file = None;
        }
    }
}

fn open(dir: &Path, day: i64) -> io::Result<File> {
    std::fs::create_dir_all(dir)?;
    OpenOptions::new().create(true).append(true).open(dir.join(file_name(day)))
}

/// Deletes the files older than RETENTION_DAYS, by the date in their name.
fn prune(dir: &Path, prefix: &str, today: i64) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_name().to_str().and_then(|n| file_day(prefix, n)).is_some_and(|d| d <= today - RETENTION_DAYS) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// The retention for every log of ours: the app's, the administrator helper's, and the single admin-helper.log
/// earlier versions kept, which has no date in its name.
fn prune_all(dir: &Path, admin_dir: &Path) {
    let now = now_ms();
    let today = (now / DAY_MS) as i64;
    prune(dir, APP, today);
    prune(admin_dir, ADMIN, today);
    let old = admin_dir.join("admin-helper.log");
    let age = std::fs::metadata(&old).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
    if age.is_some_and(|a| a.as_millis() as u64 >= RETENTION_DAYS as u64 * DAY_MS) {
        let _ = std::fs::remove_file(old);
    }
}

fn admin_dir() -> PathBuf {
    std::env::temp_dir().join("pwshCommander")
}

// ---- The process's log ----

enum Msg {
    Write(Record, u64),
    Flush(mpsc::SyncSender<()>),
    /// Midnight may pass while nothing is logged: the retention still applies.
    Prune,
}

struct Log {
    dir: PathBuf,
    tx: mpsc::SyncSender<Msg>,
}

static LOG: OnceLock<Log> = OnceLock::new();
static LEVEL: AtomicU8 = AtomicU8::new(Level::Info as u8);
static DROPPED: AtomicU64 = AtomicU64::new(0);

/// %LOCALAPPDATA%\pwshCommander\logs: this machine's, so it does not roam with the settings in %APPDATA%.
pub fn dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("pwshCommander").join("logs")
}

/// Starts the writer thread and logs panics. Until then (and in tests) nothing is written.
pub fn start(dir: PathBuf) {
    let (tx, rx) = mpsc::sync_channel(QUEUE);
    if LOG.set(Log { dir: dir.clone(), tx }).is_err() {
        return;
    }
    std::thread::spawn(move || {
        // Also with the level off: what an earlier level wrote is not kept longer.
        prune_all(&dir, &admin_dir());
        let mut w = Writer::new(dir);
        for m in rx {
            match m {
                Msg::Write(r, ms) => {
                    let n = DROPPED.swap(0, Ordering::Relaxed);
                    if n > 0 {
                        w.write(&Record::new(Level::Warn, "log_dropped", vec![("count", n.into())]), ms);
                    }
                    w.write(&r, ms);
                }
                Msg::Flush(done) => {
                    let _ = done.send(());
                }
                Msg::Prune => prune_all(&w.dir, &admin_dir()),
            }
        }
    });
    std::thread::spawn(|| {
        loop {
            std::thread::sleep(Duration::from_secs(3600));
            if let Some(l) = LOG.get() {
                let _ = l.tx.try_send(Msg::Prune);
            }
        }
    });
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // A release build aborts after this hook, so the line is written here, not by the thread. The panic's
        // message is left out: it may quote data.
        if enabled(Level::Error)
            && let Some(l) = LOG.get()
        {
            let at = info.location().map(|p| (p.file(), p.line()));
            let ms = now_ms();
            if let Ok(mut f) = open(&l.dir, (ms / DAY_MS) as i64) {
                let _ = f.write_all(panic_record(at).line(ms).as_bytes());
            }
        }
        before(info);
    }));
}

/// A panic's place: the source file's name only (a dependency's full path is one of the build machine).
fn panic_record(at: Option<(&str, u32)>) -> Record {
    let mut f = vec![];
    if let Some((file, line)) = at {
        let name = file.rsplit(['/', '\\']).next().unwrap_or("");
        f.push(("file", ident(name.strip_suffix(".rs").unwrap_or("?"))));
        f.push(("line", line.into()));
    }
    Record::new(Level::Error, "panic", f)
}

pub fn enabled(level: Level) -> bool {
    level != Level::Off && level as u8 <= LEVEL.load(Ordering::Relaxed)
}

/// Applies config.json's level; `announce` logs a change made while the app runs.
pub fn set_level(level: Level, announce: bool) {
    let old = LEVEL.load(Ordering::Relaxed);
    if old == level as u8 {
        return;
    }
    let change = Record::new(Level::Info, "log_level", vec![("to", level.name().into())]);
    // Under whichever of the two levels shows it.
    if announce && level > Level::Off && old < Level::Info as u8 {
        LEVEL.store(level as u8, Ordering::Relaxed);
        write(change);
        return;
    }
    if announce {
        write(change);
    }
    LEVEL.store(level as u8, Ordering::Relaxed);
}

pub fn write(r: Record) {
    if !enabled(r.level) {
        return;
    }
    let Some(l) = LOG.get() else { return };
    let ms = now_ms();
    if l.tx.try_send(Msg::Write(r, ms)).is_err() {
        DROPPED.fetch_add(1, Ordering::Relaxed);
    }
}

pub fn log(level: Level, event: &'static str, fields: Vec<(&'static str, Val)>) {
    write(Record::new(level, event, fields));
}

/// Waits (briefly) until what was logged is in the file: before the process ends.
pub fn flush() {
    if let Some(l) = LOG.get() {
        let (tx, rx) = mpsc::sync_channel(1);
        if l.tx.try_send(Msg::Flush(tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_millis(500));
        }
    }
}

/// Passes on the result of a check of what the page sent (guard.rs), logging a refusal by its command.
pub fn checked<T>(command: &'static str, r: Result<T, String>) -> Result<T, String> {
    if r.is_err() {
        log(Level::Warn, "request_refused", vec![("command", command.into())]);
    }
    r
}

/// Logs that a user file could not be read, once until it can be again (config.json is read often).
pub fn file_read(file: &'static str, problem: Option<Vec<(&'static str, Val)>>) {
    static BAD: Mutex<BTreeSet<&'static str>> = Mutex::new(BTreeSet::new());
    let Ok(mut bad) = BAD.lock() else { return };
    match problem {
        None => {
            bad.remove(file);
        }
        Some(why) => {
            if bad.insert(file) {
                log(Level::Error, "file_unreadable", [vec![("file", file.into())], why].concat());
            }
        }
    }
}

pub fn file_not_saved(file: &'static str, e: &io::Error) {
    log(Level::Error, "file_not_saved", [vec![("file", file.into())], io_error(e)].concat());
}

// ---- What the bridge reports ----

/// Why a bridge request failed.
#[derive(Clone, Debug, Default)]
pub struct Fail {
    /// For the page only, never logged.
    pub message: String,
    /// bridge (it answered with an error), timeout, disconnected or closed.
    pub why: &'static str,
    /// The exception's type and HResult.
    pub kind: Option<String>,
    pub code: Option<i64>,
}

impl Fail {
    pub fn new(why: &'static str, message: impl Into<String>) -> Fail {
        Fail { message: message.into(), why, ..Default::default() }
    }
}

/// A finished bridge request: debug, or a warning when it failed (not when the user cancelled or closed the tab).
pub fn request_record(session: u32, op: &str, id: &str, took: Duration, r: Result<&Value, &Fail>) -> Record {
    let mut f: Vec<(&'static str, Val)> =
        vec![("session", session.into()), ("op", ident(op)), ("id", id.parse::<u64>().unwrap_or(0).into()), ("ms", took.into())];
    let level = match r {
        Ok(data) => {
            if let (true, Some(items)) = (op == "list", data["items"].as_array()) {
                f.push(("items", items.len().into()));
            }
            f.push(("ok", true.into()));
            Level::Debug
        }
        Err(e) => {
            f.push(("ok", false.into()));
            f.push(("reason", e.why.into()));
            let kind = e.kind.as_deref().unwrap_or("");
            if !kind.is_empty() {
                f.push(("error", error_type(kind)));
            }
            if let Some(n) = e.code.filter(|n| *n != 0) {
                f.push(("code", code(n)));
            }
            let expected = e.why == "closed" || matches!(kind, "OperationCanceledException" | "TaskCanceledException" | "PipelineStoppedException");
            if expected { Level::Debug } else { Level::Warn }
        }
    };
    Record::new(level, if level == Level::Debug { "request" } else { "request_failed" }, f)
}

/// The bridge's events worth logging: its own errors (`log`), the plugins it loaded and what is wrong in keys.ps1
/// and plugins. `shipped` keeps the shipped plugins' names, the only ones that may be named.
pub fn bridge_records(session: u32, e: &Value, shipped: &Mutex<BTreeSet<String>>) -> Vec<Record> {
    let s = || ("session", Val::from(session));
    match e["t"].as_str() {
        Some("log") => {
            let level = if e["level"] == "warn" { Level::Warn } else { Level::Error };
            let mut f = vec![s(), ("area", known(e["area"].as_str().unwrap_or(""), &AREAS)), ("error", error_type(e["errorType"].as_str().unwrap_or("")))];
            if let Some(n) = e["errorCode"].as_i64().filter(|n| *n != 0) {
                f.push(("code", code(n)));
            }
            vec![Record::new(level, "bridge_error", f)]
        }
        Some("plugins") => {
            let all = e["plugins"].as_array().map(Vec::as_slice).unwrap_or_default();
            let of = |source: &str, status: &str| all.iter().filter(|p| p["source"] == source && p["status"] == status).count();
            let names: BTreeSet<String> =
                all.iter().filter(|p| p["source"] == "shipped").filter_map(|p| p["name"].as_str().map(str::to_string)).collect();
            let loaded: Vec<Value> =
                all.iter().filter(|p| p["source"] == "shipped" && p["status"] == "ok").map(|p| ident(p["name"].as_str().unwrap_or("")).0).collect();
            *shipped.lock().unwrap() = names;
            vec![Record::new(
                Level::Info,
                "plugins",
                vec![s(), ("shipped", Val(Value::Array(loaded))), ("user", of("user", "ok").into()), ("userSkipped", of("user", "skipped").into())],
            )]
        }
        Some("keys") => {
            let errors = e["def"]["errors"].as_array().map(Vec::as_slice).unwrap_or_default();
            let shipped = shipped.lock().unwrap();
            errors
                .iter()
                .take(50)
                .enumerate()
                .map(|(i, x)| {
                    let text = x.as_str().unwrap_or("");
                    let mut f = vec![s()];
                    if let Some(rest) = text.strip_prefix("plugin ") {
                        // "plugin Git: …" or "plugin Git (Git.ps1): …"
                        let name = shipped.iter().find(|n| rest.strip_prefix(n.as_str()).is_some_and(|r| r.starts_with([':', ' '])));
                        f.push(("source", if name.is_some() { "plugin" } else { "user-plugin" }.into()));
                        if let Some(n) = name {
                            f.push(("plugin", ident(n)));
                        }
                    } else {
                        let source = if text.starts_with("keys.ps1 (default): ") {
                            "default-keys"
                        } else if text.starts_with("keys.ps1: ") {
                            "user-keys"
                        } else {
                            "other"
                        };
                        f.push(("source", source.into()));
                    }
                    if let Some(n) = line_at_end(text) {
                        f.push(("line", n.into()));
                    }
                    // No type: a mistake the keys.ps1 commands found themselves (a bad chord, a missing title).
                    let kind = e["def"]["errorTypes"][i].as_str().filter(|k| !k.is_empty());
                    f.push(("error", kind.map(error_type).unwrap_or_else(|| "definition".into())));
                    Record::new(Level::Warn, "load_error", f)
                })
                .collect()
        }
        _ => vec![],
    }
}

/// The N of "… (line N)", which the loader ends its errors with.
fn line_at_end(text: &str) -> Option<u32> {
    text.strip_suffix(')')?.rsplit_once("(line ")?.1.parse().ok()
}

// ---- What the page reports ----

/// The page's events, with only the fields known here: a script error's type and places in our own bundle, a UI
/// action's id, an agent turn's numbers.
pub fn page_record(event: &str, v: &Value, viewer: bool) -> Option<Record> {
    let n = |k: &str| Val::from(v[k].as_u64().unwrap_or(0));
    match event {
        "pageError" => {
            let name = v["name"].as_str().unwrap_or("");
            let frames: Vec<Value> = v["frames"].as_array().into_iter().flatten().take(8).filter_map(|x| x.as_str().filter(|s| is_frame(s))).map(|s| json!(s)).collect();
            Some(Record::new(
                Level::Error,
                "page_error",
                vec![
                    ("window", if viewer { "viewer" } else { "main" }.into()),
                    ("kind", if v["kind"] == "rejection" { "rejection" } else { "error" }.into()),
                    ("error", if THROWN.contains(&name) { known(name, &THROWN) } else { error_type(name) }),
                    ("frames", Val(Value::Array(frames))),
                ],
            ))
        }
        "action" => {
            let id = v["id"].as_str().filter(|s| s.bytes().all(|b| b.is_ascii_alphabetic()))?;
            Some(Record::new(Level::Debug, "action", vec![("id", ident(id))]))
        }
        "agentTurn" => Some(Record::new(
            Level::Debug,
            "agent_turn",
            vec![("ms", n("ms")), ("steps", n("steps")), ("input", n("input")), ("output", n("output")), ("ok", (v["ok"] == true).into())],
        )),
        _ => None,
    }
}

/// "index-Bx3_a.js:12:345": a script of ours and a position, no folder.
fn is_frame(s: &str) -> bool {
    let mut p = s.split(':');
    let (Some(file), Some(line), Some(col), None) = (p.next(), p.next(), p.next(), p.next()) else { return false };
    let stem = [".js", ".tsx", ".ts"].iter().find_map(|x| file.strip_suffix(x)).unwrap_or("");
    let digits = |x: &str| (1..=9).contains(&x.len()) && x.bytes().all(|b| b.is_ascii_digit());
    (1..=64).contains(&stem.len()) && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') && digits(line) && digits(col)
}

#[tauri::command]
pub fn log_event(window: WebviewWindow, event: String, fields: Value) {
    if let Some(r) = page_record(&event, &fields, window.label() != "main") {
        write(r);
    }
}

/// The app's start: its version, Windows' and WebView2's (pwsh's comes with each session).
pub fn app_start(app_version: &str) {
    use windows::Wdk::System::SystemServices::RtlGetVersion;
    use windows::Win32::System::SystemInformation::OSVERSIONINFOW;
    let mut v = OSVERSIONINFOW { dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32, ..Default::default() };
    // SAFETY: a valid structure with its size set, as the call asks for.
    let _ = unsafe { RtlGetVersion(&mut v) };
    let webview = tauri::webview_version().unwrap_or_default();
    log(
        Level::Info,
        "app_start",
        vec![
            ("version", version(app_version)),
            ("windows", version(&format!("{}.{}.{}", v.dwMajorVersion, v.dwMinorVersion, v.dwBuildNumber))),
            ("webview2", version(&webview)),
        ],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What must never be in the log, planted wherever text comes in.
    const SECRETS: [&str; 6] = [r"C:\Users\jane\Payroll.xlsx", "sk-ant-api03-hunter2", "Get-Secret prod | clip", "https://acct.blob.core.windows.net/box?sig=abc", "jane.doe@example.com", "NT AUTHORITY\\jane"];

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pwshcmd-log-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn assert_clean(line: &str) {
        for s in SECRETS {
            let escaped = json!(s).to_string();
            assert!(!line.contains(s) && !line.contains(escaped.trim_matches('"')), "{s} in {line}");
        }
        assert!(!line.contains("jane"), "{line}");
    }

    #[test]
    fn dates_round_trip() {
        assert_eq!(timestamp(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(timestamp(1_798_020_026_992), "2026-12-23T10:00:26.992Z");
        for day in [0, 59, 11_016, 11_017, 20_000, 47_540] {
            assert_eq!(file_day(APP, &file_name(day)), Some(day));
            assert_eq!(file_day(ADMIN, &dated(ADMIN, day)), Some(day));
        }
        for other in ["app-2026-13-40.log", "app-2026-1-1.log", "notes.log", "app-.log", "app-2026-12-23.log.bak"] {
            assert_eq!(file_day(APP, other), None, "{other}");
        }
    }

    #[test]
    fn keeps_thirty_days_and_only_deletes_its_own_files() {
        let d = temp_dir("prune");
        std::fs::create_dir_all(&d).unwrap();
        let today = 20_000;
        for day in [today, today - 29, today - 30, today - 400] {
            std::fs::write(d.join(file_name(day)), "x").unwrap();
        }
        std::fs::write(d.join("mine.log"), "x").unwrap();
        // Writing on a day prunes for that day.
        Writer::new(d.clone()).write(&Record::new(Level::Info, "app_start", vec![]), today as u64 * DAY_MS);
        let mut left: Vec<String> = std::fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        let mut want = vec![file_name(today - 29), file_name(today), "mine.log".to_string()];
        want.sort();
        assert_eq!(left, want);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn the_administrator_helpers_logs_expire_too() {
        let d = temp_dir("admin");
        std::fs::create_dir_all(&d).unwrap();
        let today = (now_ms() / DAY_MS) as i64;
        let old = |name: &str, days: u64| {
            let f = File::create(d.join(name)).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_millis(days * DAY_MS)).unwrap();
        };
        old(&dated(ADMIN, today - 31), 0);
        old(&dated(ADMIN, today - 1), 0);
        old("admin-helper.log", 29);
        prune_all(&d.join("logs"), &d);
        assert!(!d.join(dated(ADMIN, today - 31)).exists());
        assert!(d.join(dated(ADMIN, today - 1)).exists());
        assert!(d.join("admin-helper.log").exists());
        old("admin-helper.log", 31);
        prune_all(&d.join("logs"), &d);
        assert!(!d.join("admin-helper.log").exists());
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn starts_a_new_file_each_day() {
        let d = temp_dir("roll");
        let mut w = Writer::new(d.clone());
        let r = Record::new(Level::Info, "app_start", vec![("version", version("1.2.3"))]);
        w.write(&r, 100 * DAY_MS - 1);
        w.write(&r, 100 * DAY_MS);
        w.write(&r, 100 * DAY_MS + 1);
        let count = |day| std::fs::read_to_string(d.join(file_name(day))).unwrap().lines().count();
        assert_eq!((count(99), count(100)), (1, 2));
        let first = std::fs::read_to_string(d.join(file_name(99))).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&first).unwrap(), json!({ "ts": "1970-04-10T23:59:59.999Z", "level": "info", "event": "app_start", "version": "1.2.3" }));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_full_day_keeps_room_for_errors() {
        let d = temp_dir("full");
        std::fs::create_dir_all(&d).unwrap();
        let path = d.join(file_name(5));
        let fill = |n: u64| OpenOptions::new().create(true).write(true).truncate(false).open(&path).unwrap().set_len(n).unwrap();
        fill(MAX_BYTES - ERROR_RESERVE);
        let mut w = Writer::new(d.clone());
        let size = || std::fs::metadata(&path).unwrap().len();
        w.write(&Record::new(Level::Info, "request", vec![]), 5 * DAY_MS);
        let noted = size();
        assert!(noted > MAX_BYTES - ERROR_RESERVE, "says once that it is full");
        w.write(&Record::new(Level::Warn, "request", vec![]), 5 * DAY_MS);
        assert_eq!(size(), noted);
        w.write(&Record::new(Level::Error, "panic", vec![]), 5 * DAY_MS);
        assert!(size() > noted);
        fill(MAX_BYTES);
        w.write(&Record::new(Level::Error, "panic", vec![]), 5 * DAY_MS);
        assert_eq!(size(), MAX_BYTES);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn levels() {
        assert_eq!(Level::parse(None), Level::Info);
        assert_eq!(Level::parse(Some(&json!("loud"))), Level::Info);
        for l in [Level::Off, Level::Error, Level::Warn, Level::Info, Level::Debug] {
            assert_eq!(Level::parse(Some(&json!(l.name()))), l);
        }
        assert!(Level::Error < Level::Debug);
    }

    #[test]
    fn values_hold_no_free_text() {
        for s in SECRETS {
            assert_eq!(ident(s), "other".into(), "{s}");
            assert_eq!(error_type(s), "other".into(), "{s}");
            assert_eq!(known(s, &AREAS), "other".into(), "{s}");
            assert_eq!(version(s), "other".into(), "{s}");
        }
        assert_eq!(version("PC-JANE"), "other".into());
        assert_eq!(error_type("ItemNotFoundException"), "ItemNotFoundException".into());
        assert_eq!(error_type("hunter2Exception"), "other".into());
        assert_eq!(version("0.0.0-ci.12"), "0.0.0-ci.12".into());
        #[derive(Debug)]
        #[allow(dead_code)]
        enum E {
            Network(String),
            Signed { by: String },
        }
        assert_eq!(variant(&E::Network(SECRETS[3].into())), "Network".into());
        assert_eq!(variant(&E::Signed { by: SECRETS[4].into() }), "Signed".into());
        assert_eq!(code_in(r"C:\x\pwsh.exe: not found (0x80070002)"), Some(code(0x8007_0002)));
        assert_eq!(code_in("no code 0xZZ"), None);
        let e = io::Error::from_raw_os_error(5);
        assert_eq!(io_error(&e), vec![("error", "PermissionDenied".into()), ("code", "0x00000005".into())]);
    }

    #[test]
    fn failed_requests_log_type_and_code_only() {
        let fail = Fail { message: format!("Cannot find path '{}'", SECRETS[0]), why: "bridge", kind: Some("ItemNotFoundException".into()), code: Some(-2_146_233_087) };
        let r = request_record(2, "list", "17", Duration::from_millis(12), Err(&fail));
        let line = r.line(0);
        assert_clean(&line);
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            v,
            json!({ "ts": "1970-01-01T00:00:00.000Z", "level": "warn", "event": "request_failed", "session": 2, "op": "list", "id": 17, "ms": 12,
                "ok": false, "reason": "bridge", "error": "ItemNotFoundException", "code": "0x80131501" })
        );
        // A type name that is no identifier, a cancelled request, a closed tab.
        let odd = Fail { kind: Some(SECRETS[1].replace('-', " ")), why: "bridge", ..Default::default() };
        assert_clean(&request_record(1, SECRETS[2], SECRETS[4], Duration::ZERO, Err(&odd)).line(0));
        let cancelled = Fail { kind: Some("OperationCanceledException".into()), why: "bridge", ..Default::default() };
        assert_eq!(request_record(1, "find", "1", Duration::ZERO, Err(&cancelled)).level, Level::Debug);
        assert_eq!(request_record(1, "find", "1", Duration::ZERO, Err(&Fail::new("closed", "x"))).level, Level::Debug);
        assert_eq!(request_record(1, "find", "1", Duration::ZERO, Err(&Fail::new("timeout", "x"))).level, Level::Warn);
    }

    #[test]
    fn listings_log_their_size_not_their_items() {
        let data = json!({ "path": SECRETS[0], "items": [{ "n": SECRETS[1] }, { "n": SECRETS[4] }] });
        let r = request_record(1, "list", "3", Duration::from_millis(4), Ok(&data));
        assert_eq!(r.level, Level::Debug);
        assert!(r.fields.contains(&("items", 2usize.into())));
        assert_clean(&r.line(0));
    }

    #[test]
    fn bridge_events_name_shipped_plugins_only() {
        let shipped = Mutex::new(BTreeSet::new());
        let plugins = json!({ "t": "plugins", "plugins": [
            { "name": "Git", "source": "shipped", "status": "ok", "dir": SECRETS[0], "message": SECRETS[2] },
            { "name": "S3", "source": "shipped", "status": "disabled" },
            { "name": "jane-tools", "source": "user", "status": "ok" },
            { "name": "jane-old", "source": "user", "status": "skipped", "message": SECRETS[0] },
        ] });
        let r = bridge_records(1, &plugins, &shipped);
        assert_clean(&r[0].line(0));
        assert_eq!(r[0].fields[1..], [("shipped", Val(json!(["Git"]))), ("user", 1usize.into()), ("userSkipped", 1usize.into())]);

        let keys = json!({ "t": "keys", "def": {
            "path": SECRETS[0],
            "errors": [
                format!("keys.ps1: Cannot find '{}' (line 12)", SECRETS[0]),
                format!("plugin Git (Git.ps1): {} (line 3)", SECRETS[2]),
                format!("plugin jane-tools (jane.ps1): {} (line 7)", SECRETS[1]),
                format!("{} not found; using the built-in keys.", SECRETS[0]),
            ],
            "errorTypes": ["ItemNotFoundException", "", SECRETS[1]],
        } });
        let r = bridge_records(1, &keys, &shipped);
        assert_eq!(r.len(), 4);
        for x in &r {
            assert_clean(&x.line(0));
        }
        assert_eq!(r[0].fields[1..], [("source", "user-keys".into()), ("line", 12u32.into()), ("error", "ItemNotFoundException".into())]);
        assert_eq!(r[1].fields[1..], [("source", "plugin".into()), ("plugin", "Git".into()), ("line", 3u32.into()), ("error", "definition".into())]);
        assert_eq!(r[2].fields[1], ("source", "user-plugin".into()));

        let log = json!({ "t": "log", "level": "error", "message": SECRETS[0], "area": "listing-pool", "errorType": "IOException", "errorCode": -2_147_024_864i64 });
        let r = bridge_records(1, &log, &shipped);
        assert_clean(&r[0].line(0));
        assert_eq!(r[0].fields[1..], [("area", "listing-pool".into()), ("error", "IOException".into()), ("code", "0x80070020".into())]);
        let log = json!({ "t": "log", "level": "warn", "message": SECRETS[0], "area": "skill", "errorType": "UnauthorizedAccessException" });
        assert_eq!(bridge_records(1, &log, &shipped)[0].fields[1..], [("area", "skill".into()), ("error", "UnauthorizedAccessException".into())]);
        // What says nothing about errors is not logged at all.
        for t in ["loc", "prompt", "busy", "jobs", "progress", "select", "view", "list", "overwrite", "skill"] {
            assert!(bridge_records(1, &json!({ "t": t, "path": SECRETS[0], "command": SECRETS[0] }), &shipped).is_empty(), "{t}");
        }
    }

    #[test]
    fn page_events_are_rebuilt_from_known_fields() {
        let e = json!({ "kind": "rejection", "name": "TypeError", "message": SECRETS[0], "frames": ["index-Bx3_a.js:12:345", SECRETS[0], "a/b.js:1:2", "x.js:1", "jane doe.js:1:2"] });
        let r = page_record("pageError", &e, false).unwrap();
        assert_clean(&r.line(0));
        assert_eq!(r.fields[1..], [("kind", "rejection".into()), ("error", "TypeError".into()), ("frames", Val(json!(["index-Bx3_a.js:12:345"])))]);
        assert_eq!(page_record("action", &json!({ "id": "copy" }), false).unwrap().fields, vec![("id", "copy".into())]);
        assert_eq!(page_record("action", &json!({ "id": SECRETS[2] }), false), None);
        assert_eq!(page_record(SECRETS[0], &json!({}), false), None);
        let turn = page_record("agentTurn", &json!({ "ms": 900, "steps": 2, "input": 10, "output": SECRETS[1], "ok": true, "model": SECRETS[1] }), false).unwrap();
        assert_clean(&turn.line(0));
        assert_eq!(turn.fields[3], ("output", 0u64.into()));
    }

    #[test]
    fn panics_log_their_place() {
        let r = panic_record(Some((r"C:\Users\jane\.cargo\registry\src\x\src\lib.rs", 41)));
        assert_clean(&r.line(0));
        assert_eq!(r.fields, vec![("file", "lib".into()), ("line", 41u32.into())]);
    }
}
