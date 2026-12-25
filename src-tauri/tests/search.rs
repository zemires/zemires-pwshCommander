// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The search helper as a real process: the app's own exe with its switch.
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use pwshcommander::search::host::{Ask, SearchHost};
use pwshcommander::search::index_op;
use serde_json::Value;

const LONG: Duration = Duration::from_secs(600);

fn host(idle: Duration) -> SearchHost {
    host_with(idle, std::env::temp_dir().join("pwshcmd-host-no-such-history.json"))
}

fn host_with(idle: Duration, history: PathBuf) -> SearchHost {
    SearchHost::new(PathBuf::from(env!("CARGO_BIN_EXE_pwshcommander")), idle, history)
}

/// A folder with one file, in a folder of its own.
fn tree(name: &str) -> (PathBuf, PathBuf) {
    let top = std::env::temp_dir().join(format!("pwshcmd-host-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&top);
    let root = top.join("root");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
    (top, root)
}

fn names(typed: &str) -> Ask {
    Ask { text: typed.into(), limit: 10, ..Default::default() }
}

fn text(p: &Path) -> String {
    p.display().to_string()
}

fn settled(h: &SearchHost, root: &Path) -> Value {
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let v = h.query(&text(root), &names("main")).unwrap();
        if v["busy"] == false {
            return v;
        }
        assert!(Instant::now() < end, "the index is not ready");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn running(pid: u32) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

#[test]
fn answers_and_starts_again_after_it_was_killed() {
    let (top, root) = tree("kill");
    let h = host(LONG);
    assert_eq!(settled(&h, &root)["items"][0]["p"], "src/main.rs");
    let pid = h.pid().unwrap();
    assert!(Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output().unwrap().status.success());
    assert!(h.query(&text(&root), &names("main")).is_err());
    assert_eq!(settled(&h, &root)["items"][0]["p"], "src/main.rs");
    assert_ne!(h.pid(), Some(pid));
    h.shutdown();
    let _ = std::fs::remove_dir_all(&top);
}

#[test]
fn the_root_can_be_renamed_after_stop() {
    let (top, root) = tree("rename");
    let h = host(LONG);
    settled(&h, &root);
    index_op(&h, "stop", None).unwrap();
    assert!(h.pid().is_none());
    std::fs::rename(&root, top.join("renamed")).unwrap();
    // The old root is gone: an error, not an empty list.
    assert!(h.query(&text(&root), &names("main")).is_err());
    let _ = std::fs::remove_dir_all(&top);
}

#[test]
fn closes_when_unused_and_for_another_root() {
    let (top, root) = tree("idle");
    let h = host(Duration::from_secs(2));
    settled(&h, &root);
    let first = h.pid().unwrap();
    settled(&h, &root.join("src"));
    let second = h.pid().unwrap();
    assert_ne!(first, second);
    assert!(!running(first));
    std::thread::sleep(Duration::from_secs(4));
    assert_eq!(h.pid(), None);
    assert!(!running(second));
    let _ = std::fs::remove_dir_all(&top);
}

#[test]
fn finds_text_in_files() {
    let (top, root) = tree("text");
    let h = host(LONG);
    let end = Instant::now() + Duration::from_secs(20);
    let ask = |typed: &str, definitions| h.query(&text(&root), &Ask { budget: Some(500), definitions, ..names(typed) }).unwrap();
    let v = loop {
        let v = ask("fn main", false);
        if v["busy"] == false {
            break v;
        }
        assert!(Instant::now() < end, "the text index is not ready");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!((&v["items"][0]["p"], &v["items"][0]["l"], &v["items"][0]["t"]), (&"src/main.rs".into(), &1.into(), &"fn main() {}".into()));
    assert_eq!(v["more"], false);
    // As a definition: the name, not the keyword before it.
    assert_eq!(ask("main", true)["items"][0]["l"], 1);
    assert_eq!(ask("fn", true)["total"], 0);
    h.shutdown();
    let _ = std::fs::remove_dir_all(&top);
}

/// The app killed: its end of the pipe closes, and the helper ends by itself.
#[test]
fn ends_when_its_input_closes() {
    use std::io::Write;
    let (top, root) = tree("eof");
    let mut c = Command::new(env!("CARGO_BIN_EXE_pwshcommander"))
        .arg("--search-helper")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut input = c.stdin.take().unwrap();
    writeln!(input, "{}", serde_json::json!({ "root": text(&root), "names": false })).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert!(c.try_wait().unwrap().is_none(), "the helper ended too early");
    drop(input);
    let end = Instant::now() + Duration::from_secs(10);
    while c.try_wait().unwrap().is_none() {
        if Instant::now() > end {
            let _ = c.kill();
            panic!("the helper still runs");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = std::fs::remove_dir_all(&top);
}

#[test]
fn the_history_can_be_cleared_while_an_index_is_open() {
    let (top, root) = tree("history");
    let h = host_with(LONG, top.join("opened.json"));
    settled(&h, &root);
    let pid = h.pid();
    let why = |h: &SearchHost| h.query(&text(&root), &names("")).unwrap()["items"][0]["w"].clone();
    assert_eq!(why(&h), Value::Null);
    h.history().record(&root.join(r"src\main.rs")).unwrap();
    assert_eq!(why(&h), "opened");
    h.history().clear().unwrap();
    assert_eq!(why(&h), Value::Null);
    assert_eq!(h.pid(), pid);
    h.shutdown();
    let _ = std::fs::remove_dir_all(&top);
}

#[test]
fn the_cmdlets_control_the_index() {
    let (top, root) = tree("cmdlets");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    let h = host(LONG);
    let op = |op: &str, path: Option<&str>| index_op(&h, op, path);
    assert!(op("get", None).unwrap().is_none());
    assert!(op("update", None).unwrap_err().contains("Start-PcFileIndex"));
    assert!(op("start", Some(&text(&root.join("nowhere")))).is_err() && op("start", None).is_err() && op("other", None).is_err());
    // A folder in a work tree opens the whole tree.
    assert_eq!(op("start", Some(&text(&root.join("src")))).unwrap().unwrap().root, text(&root));
    let pid = h.pid();
    let end = Instant::now() + Duration::from_secs(20);
    let ready = loop {
        let i = op("get", None).unwrap().unwrap();
        if !i.busy && i.text {
            break i;
        }
        assert!(Instant::now() < end, "the index is not ready");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(ready.files, 1);
    // Asking is no use of it.
    std::thread::sleep(Duration::from_millis(300));
    assert!(op("get", None).unwrap().unwrap().unused >= 0.3);
    assert!(op("update", None).unwrap().unwrap().unused < 0.3);
    // The same folder again keeps it, and only the query that opens an index says so.
    op("start", Some(&text(&root))).unwrap();
    assert_eq!(h.pid(), pid);
    assert_eq!(h.query(&text(&root), &names("")).unwrap()["started"], Value::Null);
    op("stop", None).unwrap();
    op("stop", None).unwrap();
    assert!(h.pid().is_none());
    assert_eq!(h.query(&text(&root), &names("")).unwrap()["started"], true);
    h.shutdown();
    let _ = std::fs::remove_dir_all(&top);
}
