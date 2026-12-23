// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The app's log of a real session at level debug (`pnpm bridge` first): the events are there, what the user listed
//! and typed is not. A file of its own, because the log is one per process.
//! Run: cargo test --manifest-path src-tauri/Cargo.toml --test applog -- --include-ignored
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use pwshcommander::applog::{self, Level};
use pwshcommander::session::{PwshSession, SessionOptions};
use serde_json::{Value, json};
use tokio::sync::mpsc;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pwsh and the built bridge"]
async fn logs_a_session_without_its_contents() {
    let dir = std::env::temp_dir().join(format!("pwshcmd-applog-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let (logs, work) = (dir.join("logs"), dir.join("hunter2-folder"));
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(work.join("hunter2-file.txt"), "hunter2-content").unwrap();
    let keys = work.join("keys.ps1");
    std::fs::write(&keys, "Set-PcKey F5 copy\nGet-Item 'C:\\hunter2-missing' -ErrorAction Stop\n").unwrap();
    applog::start(logs.clone());
    applog::set_level(Level::Debug, false);

    let bridge_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/bridge");
    assert!(bridge_dir.join("init.ps1").exists(), "run `pnpm bridge` first");
    let (tx, mut events) = mpsc::unbounded_channel::<Value>();
    let s = PwshSession::start(
        SessionOptions {
            cols: 120,
            rows: 30,
            cwd: work.clone(),
            bridge_dir,
            keys_path: Some(keys.display().to_string()),
            shipped_plugins_path: Some(dir.join("no-plugins").display().to_string()),
            log_id: 7,
            ..Default::default()
        },
        Arc::new(|_| {}),
        Arc::new(move |e| {
            let _ = tx.send(e);
        }),
    )
    .await
    .expect("session starts");
    tokio::time::timeout(Duration::from_secs(40), async {
        while let Some(e) = events.recv().await {
            if e["t"] == "prompt" {
                return;
            }
        }
        panic!("no prompt");
    })
    .await
    .expect("a prompt within 40 s");

    s.request("list", json!({ "path": work.display().to_string() })).await.expect("lists");
    let missing = s.request("list", json!({ "path": r"C:\hunter2-missing" })).await.unwrap_err();
    assert!(missing.contains("hunter2"), "the page still gets the message: {missing}");
    s.request("read", json!({ "path": r"C:\hunter2-missing" })).await.unwrap_err();
    s.request("run", json!({ "kind": "typed", "script": "Write-Output hunter2-typed" })).await.expect("runs");
    s.dispose_and_wait(5000);
    applog::flush();

    let file = std::fs::read_dir(&logs).unwrap().next().expect("a log file").unwrap().path();
    let text = std::fs::read_to_string(file).unwrap();
    assert!(!text.to_lowercase().contains("hunter2"), "{text}");
    if let Ok(user) = std::env::var("USERNAME") {
        assert!(!text.to_lowercase().contains(&format!("\\{}", user.to_lowercase())), "{text}");
    }
    let lines: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).expect("a JSON line")).collect();
    let find = |event: &str, op: Option<&str>| {
        lines.iter().find(|l| l["event"] == event && op.is_none_or(|o| l["op"] == o)).unwrap_or_else(|| panic!("no {event} {op:?} in\n{text}"))
    };
    assert_eq!(find("session_open", None)["session"], 7);
    assert!(find("session_ready", None)["pwsh"].as_str().unwrap().starts_with('7'));
    let load = find("load_error", None);
    assert_eq!((&load["source"], &load["line"], &load["error"]), (&json!("user-keys"), &json!(2), &json!("ItemNotFoundException")));
    assert_eq!(find("request", Some("list"))["items"], 2);
    for op in ["list", "read"] {
        let f = find("request_failed", Some(op));
        assert_eq!((&f["level"], &f["reason"]), (&json!("warn"), &json!("bridge")));
        assert!(f["error"].as_str().unwrap().ends_with("Exception"), "{f}");
    }
    find("request", Some("run"));
    find("session_closed", None);
    // Closing the tab ends pwsh on purpose: no error.
    assert!(!lines.iter().any(|l| l["level"] == "error"), "{text}");
    let _ = std::fs::remove_dir_all(dir);
}
