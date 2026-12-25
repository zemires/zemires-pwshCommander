// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The helper process: `pwshCommander.exe --search-helper`. It indexes one folder and answers queries, one JSON
//! object per line on its pipes, until its input closes: that happens too when the app is killed, so no helper is
//! left behind. One process holds one root; closing an index is ending the process, which also gives back its memory.
//!
//! In:  `{"root": …, "names": bool}`, then `{"id": n, "text": …, "limit": n, "rescan": bool}`
//! Out: `{"id": n, "items": [{p,s,m,h}], "total": n, "files": n, "busy": bool, "ms": n}`; `{"error": …}` when the
//!      folder cannot be indexed
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use fff_search::{
    FilePicker, FilePickerOptions, FuzzySearchOptions, PaginationArgs, QueryParser, SharedFilePicker, SharedFrecency,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::names::Names;

/// The switch that makes the app's exe the helper (`lib.rs` run).
pub const SWITCH: &str = "--search-helper";
/// How long the first index may take before a missing watcher is given up.
const WATCHER_WAIT: Duration = Duration::from_secs(600);

#[derive(Serialize, Deserialize)]
pub struct Open {
    pub root: String,
    /// File names only, without opening any file (cloud folders).
    pub names: bool,
}

#[derive(Serialize, Deserialize)]
pub struct Query {
    pub id: u64,
    pub text: String,
    pub limit: usize,
    pub rescan: bool,
}

/// One file: its path below the root with `/`, size, last write (Unix seconds) and the matched parts of the path as
/// byte ranges.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub p: String,
    pub s: u64,
    pub m: u64,
    pub h: Vec<(u32, u32)>,
}

pub enum Index {
    Full(Full),
    Names(Names),
}

impl Index {
    pub fn open(o: &Open) -> Result<Index, String> {
        let root = Path::new(&o.root);
        if o.names { Ok(Index::Names(Names::open(root))) } else { Full::open(root).map(Index::Full) }
    }

    pub fn rescan(&self) {
        match self {
            Index::Full(f) => f.rescan(),
            Index::Names(n) => n.rescan(),
        }
    }

    /// The list may still change without anything having changed on disk: ask again.
    pub fn busy(&self) -> bool {
        match self {
            Index::Full(f) => f.busy(),
            Index::Names(n) => n.busy(),
        }
    }

    pub fn search(&self, text: &str, limit: usize) -> Result<(Vec<Item>, usize, usize), String> {
        // Paths are held with /; what is typed or pasted may have \.
        let text = text.trim().replace('\\', "/");
        match self {
            Index::Full(f) => f.search(&text, limit),
            Index::Names(n) => Ok(n.search(&text, limit)),
        }
    }
}

/// The engine's index, kept current by its watcher.
pub struct Full {
    picker: SharedFilePicker,
    frecency: SharedFrecency,
    /// The first index is complete (rule 1 below).
    settled: Arc<AtomicBool>,
}

impl Full {
    fn open(root: &Path) -> Result<Full, String> {
        let f = Full { picker: SharedFilePicker::default(), frecency: SharedFrecency::default(), settled: Arc::default() };
        let options = FilePickerOptions {
            base_path: root.display().to_string(),
            // Drive roots and the home folder are asked about in the popup.
            enable_fs_root_scanning: true,
            enable_home_dir_scanning: true,
            ..Default::default()
        };
        FilePicker::new_with_shared_state(f.picker.clone(), f.frecency.clone(), options).map_err(|e| e.to_string())?;
        // Rule 1: the engine never finds a file created between its first walk and the start of its watcher.
        let (picker, frecency, settled) = (f.picker.clone(), f.frecency.clone(), f.settled.clone());
        std::thread::spawn(move || {
            picker.wait_for_watcher(WATCHER_WAIT);
            let _ = picker.trigger_full_rescan_async(&frecency);
            picker.wait_for_scan(WATCHER_WAIT);
            settled.store(true, Ordering::Release);
        });
        Ok(f)
    }

    fn rescan(&self) {
        // While the first index is built, its own rescan is still to come.
        if self.settled.load(Ordering::Acquire) {
            let _ = self.picker.trigger_full_rescan_async(&self.frecency);
        }
    }

    fn busy(&self) -> bool {
        !self.settled.load(Ordering::Acquire)
            || self.picker.read().is_ok_and(|g| g.as_ref().is_some_and(|p| p.is_scan_active()))
    }

    fn search(&self, text: &str, limit: usize) -> Result<(Vec<Item>, usize, usize), String> {
        let guard = self.picker.read().map_err(|e| e.to_string())?;
        let picker = guard.as_ref().ok_or("The index is closed")?;
        let parser = QueryParser::default();
        let query = parser.parse(text);
        let options = FuzzySearchOptions { pagination: PaginationArgs { offset: 0, limit }, ..Default::default() };
        let r = picker.fuzzy_search(&query, None, options);
        let items = r
            .items
            .iter()
            .enumerate()
            .map(|(i, f)| Item {
                p: f.relative_path(picker),
                s: f.size,
                m: f.modified,
                h: r.match_byte_offsets.get(i).map(|h| h.to_vec()).unwrap_or_default(),
            })
            .collect();
        Ok((items, r.total_matched, picker.live_file_count()))
    }
}

/// Runs the helper on the process's own pipes.
pub fn run() {
    let _ = serve(std::io::stdin().lock(), std::io::stdout().lock());
}

pub fn serve(input: impl BufRead, mut out: impl Write) -> std::io::Result<()> {
    let mut lines = input.lines();
    let Some(first) = lines.next() else { return Ok(()) };
    let opened = serde_json::from_str::<Open>(&first?).map_err(|e| e.to_string()).and_then(|o| Index::open(&o));
    let index = match opened {
        Ok(i) => i,
        Err(error) => {
            writeln!(out, "{}", json!({ "error": error }))?;
            return out.flush();
        }
    };
    for line in lines {
        let Ok(q) = serde_json::from_str::<Query>(&line?) else { continue };
        if q.rescan {
            index.rescan();
        }
        // Before the search: a scan that ends in between makes the page ask once more, never too few times.
        let busy = index.busy();
        let start = Instant::now();
        let reply = match index.search(&q.text, q.limit) {
            Ok((items, total, files)) => {
                json!({ "id": q.id, "items": items, "total": total, "files": files, "busy": busy, "ms": start.elapsed().as_millis() as u64 })
            }
            Err(error) => json!({ "error": error }),
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tree(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pwshcmd-worker-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for f in ["src/session.rs", "src/store/sessions.ts", "docs/readme.md", ".github/workflows/ci.yml", "node_modules/x/index.js"] {
            let p = d.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "text").unwrap();
        }
        d
    }

    fn open(root: &Path, names: bool) -> Index {
        Index::open(&Open { root: root.display().to_string(), names }).unwrap()
    }

    fn until(what: &str, ok: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !ok() {
            assert!(Instant::now() < end, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn paths(i: &Index, text: &str) -> Vec<String> {
        i.search(text, 50).unwrap().0.into_iter().map(|x| x.p).collect()
    }

    #[test]
    fn finds_files_by_words_in_any_order() {
        for names in [false, true] {
            let d = tree(if names { "names" } else { "full" });
            let i = open(&d, names);
            until("scan", || !i.busy());
            assert_eq!(paths(&i, "sessions store").first().map(String::as_str), Some("src/store/sessions.ts"), "names={names}");
            assert_eq!(paths(&i, r"src\session.rs").first().map(String::as_str), Some("src/session.rs"), "names={names}");
            assert!(paths(&i, "zzqxw").is_empty());
            let (items, total, files) = i.search("readme", 1).unwrap();
            assert_eq!((items[0].p.as_str(), items[0].s), ("docs/readme.md", 4));
            assert!(items[0].m > 1_600_000_000, "seconds since 1970: {}", items[0].m);
            assert!(total >= 1 && files >= 3, "{total} {files}");
            drop(i);
            let _ = std::fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn new_and_deleted_files_are_followed() {
        let d = tree("watch");
        let i = open(&d, false);
        // Created at once, most likely before the watcher runs (rule 1).
        std::fs::write(d.join("src/early.rs"), "x").unwrap();
        until("first index", || !i.busy());
        until("early file", || paths(&i, "early.rs").contains(&"src/early.rs".to_string()));
        std::fs::write(d.join("src/later.rs"), "x").unwrap();
        until("later file", || paths(&i, "later.rs").contains(&"src/later.rs".to_string()));
        std::fs::remove_file(d.join("src/later.rs")).unwrap();
        until("deleted file", || !paths(&i, "later.rs").contains(&"src/later.rs".to_string()));
        drop(i);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn names_are_listed_again_on_request() {
        let d = tree("again");
        let i = open(&d, true);
        until("scan", || !i.busy());
        std::fs::write(d.join("src/new.rs"), "x").unwrap();
        assert!(!paths(&i, "new.rs").contains(&"src/new.rs".to_string()));
        i.rescan();
        until("rescan", || paths(&i, "new.rs").contains(&"src/new.rs".to_string()));
        assert!(!paths(&i, "index.js").iter().any(|p| p.starts_with("node_modules")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn serves_lines_until_its_input_ends() {
        let d = tree("serve");
        let input = format!(
            "{}\nnot json\n{}\n",
            json!({ "root": d.display().to_string(), "names": true }),
            json!({ "id": 7, "text": "ci", "limit": 5, "rescan": false }),
        );
        let mut out = Vec::new();
        serve(input.as_bytes(), &mut out).unwrap();
        let lines: Vec<serde_json::Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["id"], 7);
        let mut out = Vec::new();
        serve(&b"{\"root\":\"Z:\\\\no\\\\such\",\"names\":false}\n"[..], &mut out).unwrap();
        assert!(String::from_utf8(out).unwrap().contains("error"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
