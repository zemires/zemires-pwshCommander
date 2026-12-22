// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! Real pwsh.exe under ConPTY with the built bridge (`pnpm bridge` first), like the integration tests in tests/int/.
//! Run: cargo test --manifest-path src-tauri/Cargo.toml -- --include-ignored --test-threads 1
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pwshcommander::session::{PwshSession, SessionOptions};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ClientOptions;
use tokio::sync::mpsc;

struct Harness {
    session: Arc<PwshSession>,
    events: mpsc::UnboundedReceiver<Value>,
    out: Arc<Mutex<String>>,
}

/// node-pty's conpty.dll, which the app bundles (`pnpm install` first).
fn node_pty_conpty() -> PathBuf {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../node_modules/node-pty/third_party/conpty/1.23.251008001/win10-x64/conpty.dll");
    assert!(p.exists(), "{} missing: run `pnpm install`", p.display());
    p
}

impl Harness {
    async fn start(cwd: PathBuf) -> Harness {
        Harness::start_with(cwd, Some(node_pty_conpty())).await
    }

    async fn start_with(cwd: PathBuf, conpty_dll: Option<PathBuf>) -> Harness {
        let bridge_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/bridge");
        assert!(bridge_dir.join("init.ps1").exists(), "run `pnpm bridge` first");
        let (tx, events) = mpsc::unbounded_channel();
        let out = Arc::new(Mutex::new(String::new()));
        let o = out.clone();
        let opts = SessionOptions {
            cols: 120,
            rows: 30,
            cwd,
            bridge_dir: bridge_dir.clone(),
            // No plugins: a quick, quiet start.
            shipped_plugins_path: Some(std::env::temp_dir().join("pwshcmd-no-plugins").display().to_string()),
            conpty_dll,
            ..Default::default()
        };
        let session = PwshSession::start(
            opts,
            Arc::new(move |d: String| o.lock().unwrap().push_str(&d)),
            Arc::new(move |e: Value| {
                let _ = tx.send(e);
            }),
        )
        .await
        .expect("session starts");
        Harness { session, events, out }
    }

    /// The next event of type `t` (others are skipped), with the terminal output on failure.
    async fn wait(&mut self, t: &str, secs: u64) -> Value {
        let found = tokio::time::timeout(Duration::from_secs(secs), async {
            loop {
                match self.events.recv().await {
                    Some(e) if e["t"] == t => return e,
                    Some(_) => continue,
                    None => panic!("event stream ended"),
                }
            }
        })
        .await;
        match found {
            Ok(e) => e,
            Err(_) => panic!("no {t} within {secs} s; terminal:\n{}", self.out.lock().unwrap()),
        }
    }
}

fn temp_dir_with(files: &[&str]) -> PathBuf {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("pwshcmd-rs-{n}"));
    std::fs::create_dir_all(&dir).unwrap();
    for f in files {
        std::fs::write(dir.join(f), "x").unwrap();
    }
    // Long names: pwsh reports locations with long names, %TEMP% may be an 8.3 path.
    PathBuf::from(dunce(dir.canonicalize().unwrap()))
}

/// canonicalize() gives \\?\C:\…; pwsh reports C:\….
fn dunce(p: PathBuf) -> String {
    p.display().to_string().trim_start_matches(r"\\?\").to_string()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh on PATH and `pnpm bridge`"]
async fn hello_arrives_with_location() {
    let dir = temp_dir_with(&[]);
    let mut h = Harness::start(dir.clone()).await;
    let hello = h.wait("hello", 30).await;
    assert_eq!(hello["location"], dir.display().to_string());
    assert_eq!(hello["pid"].as_u64(), Some(h.session.pid() as u64));
    h.session.dispose();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh on PATH and `pnpm bridge`"]
async fn lists_a_folder() {
    let dir = temp_dir_with(&["a.txt"]);
    let mut h = Harness::start(dir.clone()).await;
    h.wait("hello", 30).await;
    let l = h.session.request("list", json!({ "path": dir.display().to_string() })).await.expect("list");
    assert_eq!(l["provider"], "FileSystem");
    let names: Vec<&str> = l["items"].as_array().unwrap().iter().filter_map(|i| i["n"].as_str()).collect();
    assert!(names.contains(&"a.txt"), "{names:?}");
    h.session.dispose();
}

/// The risk of the whole prototype: the bridge wakes PSReadLine with WriteConsoleInput while it waits
/// at the prompt. Nothing is written to the terminal here.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh on PATH and `pnpm bridge`"]
async fn cd_runs_while_the_prompt_is_idle() {
    cd_while_idle(Some(node_pty_conpty())).await;
}

/// The same under Windows' own ConPTY (kernel32), for the report: no sideloaded dll to ship then.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh on PATH and `pnpm bridge`"]
async fn cd_runs_while_the_prompt_is_idle_kernel32_conpty() {
    cd_while_idle(None).await;
}

async fn cd_while_idle(conpty_dll: Option<PathBuf>) {
    let dir = temp_dir_with(&[]);
    let mut h = Harness::start_with(dir, conpty_dll).await;
    h.wait("hello", 30).await;
    h.wait("prompt", 30).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let target = r"C:\Windows";
    let reply = tokio::time::timeout(Duration::from_secs(5), h.session.request("cd", json!({ "path": target })))
        .await
        .unwrap_or_else(|_| panic!("cd not run within 5 s; terminal:\n{}", h.out.lock().unwrap()));
    reply.expect("cd");
    let loc = h.wait("loc", 5).await;
    assert_eq!(loc["path"], target);
    h.session.dispose();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh on PATH and `pnpm bridge`"]
async fn utf8_survives_chunk_boundaries() {
    let dir = temp_dir_with(&[]);
    let mut h = Harness::start(dir).await;
    h.wait("hello", 30).await;
    h.wait("prompt", 30).await;
    h.session.write("[Console]::Out.Write('ü😀' * 20000); 'done-marker'\r");
    h.wait("prompt", 30).await;
    let out = h.out.lock().unwrap().clone();
    assert!(out.contains("done-marker"), "{out}");
    assert!(!out.contains('\u{FFFD}'), "replacement character in the output");
    // ConPTY wraps lines, so count the characters rather than look for one long run.
    assert!(out.matches('😀').count() >= 20000, "{}", out.matches('😀').count());
    h.session.dispose();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh on PATH and `pnpm bridge`"]
async fn pending_requests_fail_when_pwsh_dies() {
    let dir = temp_dir_with(&[]);
    let mut h = Harness::start(dir).await;
    h.wait("hello", 30).await;
    h.wait("prompt", 30).await;
    let s = h.session.clone();
    let pending = tokio::spawn(async move { s.request("run", json!({ "kind": "typed", "script": "Start-Sleep 30" })).await });
    tokio::time::sleep(Duration::from_millis(1500)).await;
    std::process::Command::new("taskkill").args(["/F", "/PID", &h.session.pid().to_string()]).output().unwrap();
    let err = tokio::time::timeout(Duration::from_secs(10), pending).await.expect("settles").unwrap().unwrap_err();
    assert!(err == "bridge disconnected" || err == "session closed", "{err}");
    let exit = h.wait("exit", 10).await;
    assert!(exit["code"].is_number());
}

/// Only the bridge of the pwsh we started may use the pipe: another client is dropped, and the session
/// keeps working.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh on PATH and `pnpm bridge`"]
async fn a_foreign_client_is_dropped() {
    let dir = temp_dir_with(&["a.txt"]);
    let mut h = Harness::start(dir.clone()).await;
    h.wait("hello", 30).await;
    let name = format!(r"\\.\pipe\{}", h.session.pipe_name());
    let mut client = ClientOptions::new().open(&name).expect("connects");
    // While the bridge is connected, a second client may be closed before it writes anything (the write then
    // fails with "pipe is being closed"); otherwise its wrong hello closes it. Either way it reads nothing.
    if client.write_all(b"{\"t\":\"hello\",\"pid\":4,\"location\":\"x\",\"psVersion\":\"7\"}\n").await.is_ok() {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(5), BufReader::new(&mut client).read_line(&mut line))
            .await
            .expect("closed within 5 s")
            .unwrap_or(0);
        assert_eq!(n, 0, "got {line:?}");
    }
    let l = h.session.request("list", json!({ "path": dir.display().to_string() })).await.expect("still works");
    assert!(l["items"].as_array().unwrap().len() == 1);
    h.session.dispose();
}
