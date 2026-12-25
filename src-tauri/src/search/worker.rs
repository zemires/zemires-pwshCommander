// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The helper process: `pwshCommander.exe --search-helper`. It indexes one folder and answers queries, one JSON
//! object per line on its pipes, until its input closes: that happens too when the app is killed, so no helper is
//! left behind. One process holds one root; closing an index is ending the process, which also gives back its memory.
//!
//! In:  `{"root": …, "names": bool}`, then `{"id": n, "text": …, "limit": n, "rescan": bool, "budget": ms | null,
//!      "definitions": bool, "opened": [{p,score,last}] | null}`; with a budget the text is searched for in the files,
//!      with `definitions` only in names being defined; `opened` (history.rs) is sent when it changed
//! Out: `{"id": n, "items": [{p,s,m,h,g,w}], "total": n, "files": n, "busy": bool, "text": text search ready, "ms": n}`; for text `{p,s,m,h,l,o,t}`
//!      and `"cut"` (the budget ran out), `"more"` (there may be more matches); `{"error": …}` when the folder
//!      cannot be indexed
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use fff_search::git::Status;
use fff_search::grep::DefinitionMode;
use fff_search::{
    FFFQuery, FileItem, FilePicker, FilePickerOptions, FuzzyQuery, FuzzySearchOptions, GrepSearchOptions, PaginationArgs, QueryParser,
    SharedFilePicker, SharedFrecency,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::history::Opened;
use super::names::Names;

/// The switch that makes the app's exe the helper (`lib.rs` run).
pub const SWITCH: &str = "--search-helper";
/// How long the first index may take before a missing watcher is given up.
const WATCHER_WAIT: Duration = Duration::from_secs(600);
/// Matches shown of one file, so a file full of them does not push out the others.
const PER_FILE: usize = 50;
/// Definitions looked at before the best names of them are chosen: the engine gives them file by file.
const DEFINITIONS: usize = 1000;
/// Files opened recently that are shown before the changed ones.
const RECENT: usize = 20;
/// Why a file is in the list of an empty input (`Item::w`).
pub const OPENED: &str = "opened";
pub const CHANGED: &str = "changed";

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
    /// Search the text in the files, for at most this many milliseconds.
    #[serde(default)]
    pub budget: Option<u64>,
    /// Only where the text is in the name a line defines (with `budget`).
    #[serde(default)]
    pub definitions: bool,
    /// The files opened below the root, when that changed.
    #[serde(default)]
    pub opened: Option<Vec<Opened>>,
}

/// One file: its path below the root with `/`, size, last write (Unix seconds) and the matched parts of the path as
/// byte ranges. For a match in a file's text: its line (from 1), where that line starts in the file (bytes) and the line
/// without its indentation, which `h` is in then. `g`: its state in git, when changed; `w`: OPENED or CHANGED.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub p: String,
    pub s: u64,
    pub m: u64,
    pub h: Vec<(u32, u32)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub l: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub o: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub t: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub g: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub w: Option<String>,
}

/// Matches in files' text.
#[derive(Default)]
pub struct Found {
    pub items: Vec<Item>,
    pub files: usize,
    /// The time budget ran out first.
    pub cut: bool,
    /// There may be more matches than these.
    pub more: bool,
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

    /// What was opened below the root, the last one first.
    pub fn set_opened(&mut self, opened: Vec<Opened>) {
        match self {
            Index::Full(f) => f.set_opened(opened),
            Index::Names(n) => n.opened = opened,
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

    /// The text of every file can be searched fast; before that, a search reads the files.
    pub fn text_ready(&self) -> bool {
        match self {
            Index::Full(f) => f.text_ready(),
            Index::Names(_) => true,
        }
    }

    /// Finds `text` as it is typed, any case unless it has a capital. Nothing in a cloud folder: that would download
    /// its files.
    pub fn grep(&self, text: &str, limit: usize, budget: Duration) -> Result<Found, String> {
        match self {
            Index::Full(f) => f.grep(text, limit, budget),
            Index::Names(_) => Ok(Found::default()),
        }
    }

    /// Finds the lines that define a function, class, type… with `text` in its name, the closest names first.
    pub fn definitions(&self, text: &str, limit: usize, budget: Duration) -> Result<Found, String> {
        match self {
            Index::Full(f) => f.definitions(text.trim(), limit, budget),
            Index::Names(_) => Ok(Found::default()),
        }
    }
}

/// The engine's index, kept current by its watcher.
pub struct Full {
    picker: SharedFilePicker,
    frecency: SharedFrecency,
    /// The first index is complete (rule 1 below).
    settled: Arc<AtomicBool>,
    opened: Vec<Opened>,
    /// Files that had a score for being opened and have none now (the history was cleared).
    unscored: Vec<String>,
}

/// A file's state in git, None when it is as committed.
fn git_state(s: Option<Status>) -> Option<&'static str> {
    let s = s?;
    [
        (Status::CONFLICTED, "conflict"),
        (Status::WT_NEW, "untracked"),
        (Status::INDEX_NEW, "added"),
        (Status::INDEX_RENAMED | Status::WT_RENAMED, "renamed"),
        (Status::INDEX_MODIFIED | Status::WT_MODIFIED | Status::INDEX_TYPECHANGE | Status::WT_TYPECHANGE, "modified"),
    ]
    .into_iter()
    .find(|(flags, _)| s.intersects(*flags))
    .map(|(_, name)| name)
}

/// How well a definition's name fits what was typed, best first: the whole name, its start, somewhere in it.
/// `at`: the matched part of `line`.
fn name_rank(line: &str, at: (u32, u32)) -> u8 {
    let part = |c: char| c.is_alphanumeric() || c == '_';
    let before = line.get(..at.0 as usize).is_some_and(|s| s.ends_with(part));
    let after = line.get(at.1 as usize..).is_some_and(|s| s.starts_with(part));
    match (before, after) {
        (false, false) => 0,
        (false, true) => 1,
        _ => 2,
    }
}

fn item(f: &FileItem, picker: &FilePicker) -> Item {
    Item { p: f.relative_path(picker), s: f.size, m: f.modified, g: git_state(f.git_status).map(String::from), ..Default::default() }
}

impl Full {
    fn open(root: &Path) -> Result<Full, String> {
        let f = Full { picker: SharedFilePicker::default(), frecency: SharedFrecency::default(), settled: Arc::default(), opened: vec![], unscored: vec![] };
        let options = FilePickerOptions {
            base_path: root.display().to_string(),
            // Drive roots and the home folder are asked about in the popup.
            enable_fs_root_scanning: true,
            enable_home_dir_scanning: true,
            enable_content_indexing: true,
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
            // The git states come after the files.
            || !self.picker.wait_for_git_status(Duration::ZERO)
    }

    fn set_opened(&mut self, opened: Vec<Opened>) {
        let gone = std::mem::replace(&mut self.opened, opened).into_iter().map(|o| o.p);
        self.unscored.extend(gone);
        self.unscored.retain(|p| !self.opened.iter().any(|o| o.p == *p));
    }

    /// Gives the opened files their score, with which the engine ranks them higher. Before every search, since a
    /// scan makes the list anew; it only writes when a score is missing.
    fn score_opened(&self) -> Result<(), String> {
        let missing: Vec<(std::path::PathBuf, i16)> = {
            let guard = self.picker.read().map_err(|e| e.to_string())?;
            let picker = guard.as_ref().ok_or("The index is closed")?;
            let all = self.unscored.iter().map(|p| (p, 0)).chain(self.opened.iter().map(|o| (&o.p, o.score)));
            all.map(|(p, score)| (full(picker, p), score))
                .filter(|(p, score)| picker.get_file_by_path(p).is_some_and(|f| f.access_frecency_score != *score))
                .collect()
        };
        if missing.is_empty() {
            return Ok(());
        }
        let mut guard = self.picker.write().map_err(|e| e.to_string())?;
        let picker = guard.as_mut().ok_or("The index is closed")?;
        for (p, score) in missing {
            if let Some((_, f)) = picker.get_mut_file_by_path(p) {
                f.access_frecency_score = score;
            }
        }
        Ok(())
    }

    /// For an empty input: the files opened last, then those changed in git, the last written first.
    fn suggested(&self, picker: &FilePicker, limit: usize) -> Vec<Item> {
        let why = |f: &FileItem, w: &str| Item { w: Some(w.into()), ..item(f, picker) };
        let opened = self.opened.iter().filter_map(|o| picker.get_file_by_path(full(picker, &o.p))).filter(|f| !f.is_deleted());
        let mut items: Vec<Item> = opened.take(RECENT).map(|f| why(f, OPENED)).collect();
        let mut changed: Vec<&FileItem> = picker.get_files().iter().filter(|f| !f.is_deleted() && git_state(f.git_status).is_some()).collect();
        changed.sort_by_key(|f| std::cmp::Reverse(f.modified));
        let changed: Vec<Item> = changed
            .into_iter()
            .take(limit + RECENT)
            .map(|f| why(f, CHANGED))
            .filter(|c| !items.iter().any(|o| o.p == c.p))
            .collect();
        items.extend(changed);
        items.truncate(limit);
        items
    }

    fn search(&self, text: &str, limit: usize) -> Result<(Vec<Item>, usize, usize), String> {
        self.score_opened()?;
        let guard = self.picker.read().map_err(|e| e.to_string())?;
        let picker = guard.as_ref().ok_or("The index is closed")?;
        if text.is_empty() {
            let items = self.suggested(picker, limit);
            if !items.is_empty() {
                return Ok((items, picker.live_file_count(), picker.live_file_count()));
            }
        }
        let parser = QueryParser::default();
        let query = parser.parse(text);
        let options = FuzzySearchOptions { pagination: PaginationArgs { offset: 0, limit }, ..Default::default() };
        let r = picker.fuzzy_search(&query, None, options);
        let items = r
            .items
            .iter()
            .enumerate()
            .map(|(i, f)| Item { h: r.match_byte_offsets.get(i).map(|h| h.to_vec()).unwrap_or_default(), ..item(f, picker) })
            .collect();
        Ok((items, r.total_matched, picker.live_file_count()))
    }

    fn text_ready(&self) -> bool {
        self.settled.load(Ordering::Acquire)
            && self.picker.read().is_ok_and(|g| g.as_ref().is_some_and(|p| p.get_scan_progress().is_warmup_complete))
    }

    fn grep(&self, text: &str, limit: usize, budget: Duration) -> Result<Found, String> {
        self.lines(text, limit, budget, DefinitionMode::Off)
    }

    fn definitions(&self, text: &str, limit: usize, budget: Duration) -> Result<Found, String> {
        let mut f = self.lines(text, limit.max(DEFINITIONS), budget, DefinitionMode::DefinitionOnly)?;
        // Stable: equally good names stay in the engine's order.
        f.items.sort_by_key(|i| i.h.iter().map(|h| name_rank(i.t.as_deref().unwrap_or_default(), *h)).min());
        f.more |= f.items.len() > limit;
        f.items.truncate(limit);
        Ok(f)
    }

    fn lines(&self, text: &str, limit: usize, budget: Duration, definitions: DefinitionMode) -> Result<Found, String> {
        let only = definitions == DefinitionMode::DefinitionOnly;
        let per_file_max = if only { DEFINITIONS } else { PER_FILE };
        let guard = self.picker.read().map_err(|e| e.to_string())?;
        let picker = guard.as_ref().ok_or("The index is closed")?;
        // Not parsed: the engine would take `!x`, `src/` or `*.rs` in the text for filters.
        let query = FFFQuery { raw_query: text, constraints: Default::default(), fuzzy_query: FuzzyQuery::Text(text), location: None };
        let options = GrepSearchOptions {
            page_limit: limit,
            max_matches_per_file: per_file_max,
            time_budget_ms: budget.as_millis() as u64,
            // Also when nothing matched yet.
            enforce_time_budget: true,
            trim_whitespace: true,
            classify_definitions: definitions,
            ..Default::default()
        };
        let r = picker.grep(&query, &options);
        let mut per_file = vec![0usize; r.files.len()];
        let mut items = Vec::with_capacity(r.matches.len());
        for m in r.matches {
            let Some(f) = r.files.get(m.file_index) else { continue };
            per_file[m.file_index] += 1;
            let mut h = m.match_byte_offsets.to_vec();
            if only {
                // The name alone, not the same text further on in the line (`fn store(store: Store)`).
                h.retain(|r| f.is_definition_match(&m.line_content, &[*r]));
            }
            items.push(Item {
                h,
                l: Some(m.line_number),
                o: Some(m.byte_offset),
                t: Some(m.line_content),
                ..item(f, picker)
            });
        }
        let unfinished = r.next_file_offset != 0;
        Ok(Found {
            cut: unfinished && items.len() < limit,
            more: unfinished || per_file.iter().any(|n| *n >= per_file_max),
            items,
            files: picker.live_file_count(),
        })
    }
}

/// A path of the index, in full.
fn full(picker: &FilePicker, p: &str) -> std::path::PathBuf {
    picker.base_path().join(p.replace('/', "\\"))
}

/// Runs the helper on the process's own pipes.
pub fn run() {
    let _ = serve(std::io::stdin().lock(), std::io::stdout().lock());
}

pub fn serve(input: impl BufRead, mut out: impl Write) -> std::io::Result<()> {
    let mut lines = input.lines();
    let Some(first) = lines.next() else { return Ok(()) };
    let opened = serde_json::from_str::<Open>(&first?).map_err(|e| e.to_string()).and_then(|o| Index::open(&o));
    let mut index = match opened {
        Ok(i) => i,
        Err(error) => {
            writeln!(out, "{}", json!({ "error": error }))?;
            return out.flush();
        }
    };
    for line in lines {
        let Ok(q) = serde_json::from_str::<Query>(&line?) else { continue };
        if let Some(o) = q.opened {
            index.set_opened(o);
        }
        if q.rescan {
            index.rescan();
        }
        // Before the search: a scan that ends in between makes the page ask once more, never too few times.
        let busy = index.busy() || (q.budget.is_some() && !index.text_ready());
        let start = Instant::now();
        let reply = match q.budget {
            None => index.search(&q.text, q.limit).map(|(items, total, files)| json!({ "items": items, "total": total, "files": files })),
            Some(ms) => {
                let budget = Duration::from_millis(ms);
                if q.definitions { index.definitions(&q.text, q.limit, budget) } else { index.grep(&q.text, q.limit, budget) }
            }
            .map(|f| json!({ "total": f.items.len(), "items": f.items, "files": f.files, "cut": f.cut, "more": f.more })),
        };
        let reply = match reply {
            Ok(mut v) => {
                v["id"] = json!(q.id);
                v["busy"] = json!(busy);
                v["text"] = json!(index.text_ready());
                v["ms"] = json!(start.elapsed().as_millis() as u64);
                v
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

    fn opened(p: &str, score: i16, last: u64) -> Opened {
        Opened { p: p.into(), score, last }
    }

    fn git(d: &Path, args: &[&str]) {
        let id = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
        let out = std::process::Command::new("git").arg("-C").arg(d).args(id).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn suggestions(i: &Index) -> Vec<(String, String, String)> {
        let text = |t: Option<String>| t.unwrap_or_default();
        i.search("", 50).unwrap().0.into_iter().map(|x| (x.p, text(x.w), text(x.g))).collect()
    }

    fn row(p: &str, w: &str, g: &str) -> (String, String, String) {
        (p.into(), w.into(), g.into())
    }

    #[test]
    fn an_empty_input_gives_opened_then_changed_files() {
        let d = tree("changed");
        std::fs::write(d.join(".gitignore"), "node_modules/\n").unwrap();
        git(&d, &["init", "-q"]);
        git(&d, &["add", "."]);
        git(&d, &["commit", "-qm", "one"]);
        std::fs::write(d.join("docs/readme.md"), "changed text").unwrap();
        std::fs::write(d.join("src/new.rs"), "x").unwrap();
        let mut i = open(&d, false);
        until("states", || !i.busy());
        // Written within one second: their order is open.
        let mut all = suggestions(&i);
        all.sort();
        assert_eq!(all, [row("docs/readme.md", CHANGED, "modified"), row("src/new.rs", CHANGED, "untracked")]);
        i.set_opened(vec![opened("src/new.rs", 5, 9), opened("gone.rs", 5, 8), opened("src/session.rs", 5, 7)]);
        assert_eq!(
            suggestions(&i),
            [row("src/new.rs", OPENED, "untracked"), row("src/session.rs", OPENED, ""), row("docs/readme.md", CHANGED, "modified")]
        );
        // The state is on every row, and follows git.
        assert_eq!(i.search("readme", 1).unwrap().0[0].g.as_deref(), Some("modified"));
        git(&d, &["add", "."]);
        until("staged", || suggestions(&i)[0].2 == "added");
        git(&d, &["commit", "-qm", "two"]);
        until("committed", || suggestions(&i).iter().all(|r| r.2.is_empty() && r.1 == OPENED));
        drop(i);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn opened_files_rank_higher_until_the_history_is_cleared() {
        for names in [false, true] {
            let d = tree(if names { "ranknames" } else { "rank" });
            for f in ["src/one/widget.ts", "src/two/widget.ts"] {
                std::fs::create_dir_all(d.join(f).parent().unwrap()).unwrap();
                std::fs::write(d.join(f), "x").unwrap();
            }
            let mut i = open(&d, names);
            until("scan", || !i.busy());
            let first = paths(&i, "widget")[0].clone();
            let other = if first.contains("one") { "src/two/widget.ts" } else { "src/one/widget.ts" };
            i.set_opened(vec![opened(other, 5, 9)]);
            assert_eq!(paths(&i, "widget")[0], other, "names={names}");
            assert_eq!(suggestions(&i)[0], row(other, OPENED, ""), "names={names}");
            // Also after the files were listed again.
            i.rescan();
            until("rescan", || !i.busy());
            assert_eq!(paths(&i, "widget")[0], other, "names={names}");
            i.set_opened(vec![]);
            assert_eq!(paths(&i, "widget")[0], first, "names={names}");
            drop(i);
            let _ = std::fs::remove_dir_all(&d);
        }
    }

    const LONG: Duration = Duration::from_secs(5);

    fn hits(i: &Index, text: &str) -> Vec<(String, u64)> {
        i.grep(text, 100, LONG).unwrap().items.into_iter().map(|x| (x.p, x.l.unwrap())).collect()
    }

    #[test]
    fn finds_text_with_its_line() {
        let d = tree("grep");
        // CRLF, an umlaut before the match, and characters the engine would take for a filter.
        std::fs::write(d.join("src/store/panel.ts"), "first\r\n    // grün Needle here\r\nif (a !== b) x*.ts src/\r\n").unwrap();
        let i = open(&d, false);
        until("text index", || !i.busy() && i.text_ready());
        let f = i.grep("needle", 100, LONG).unwrap();
        assert_eq!((f.items.len(), f.cut, f.more), (1, false, false));
        let m = &f.items[0];
        assert_eq!((m.p.as_str(), m.l, m.o), ("src/store/panel.ts", Some(2), Some(7)));
        let line = m.t.as_deref().unwrap();
        assert_eq!(line.trim_end(), "// grün Needle here");
        assert_eq!(&line[m.h[0].0 as usize..m.h[0].1 as usize], "Needle");
        // A capital makes it exact.
        assert!(hits(&i, "NEEDLE").is_empty());
        for literal in ["!== b", "*.ts src/", "x*.ts", "src/"] {
            assert_eq!(hits(&i, literal), [("src/store/panel.ts".to_string(), 3)], "{literal}");
        }
        drop(i);
        let _ = std::fs::remove_dir_all(&d);
    }

    fn defined(i: &Index, name: &str) -> Vec<(String, u64)> {
        i.definitions(name, 100, LONG).unwrap().items.into_iter().map(|x| (x.p, x.l.unwrap())).collect()
    }

    #[test]
    fn finds_definitions_by_language() {
        let d = tree("defs");
        let ts = "import { widget } from './w'\nexport class WidgetOne {\n  widgetTwo(a: number): void {}\n}\nexport const widgetThree = (a: number) => a\nexport function widgetFour(): void {}\nwidget()\n";
        let cs = "using Widget;\ninternal sealed class WidgetOne : Base {\n    public static int WidgetTwo(int a) => a;\n    var x = new WidgetOne();\n}\n";
        let rs = "use a::widget;\npub struct WidgetOne;\nimpl WidgetOne {\n    pub(crate) async fn widget_two(&self) {}\n}\nfn other(w: WidgetOne) {}\n";
        for (f, t) in [("src/w.ts", ts), ("src/W.cs", cs), ("src/w.rs", rs), ("src/w.ps1", "function Get-Widget {}\n"), ("docs/w.md", "class Widget\n")] {
            std::fs::write(d.join(f), t).unwrap();
        }
        let i = open(&d, false);
        until("text index", || !i.busy() && i.text_ready());
        let mut all = defined(&i, "widget");
        all.sort();
        let at = |f: &str, lines: &[u64]| lines.iter().map(|l| (f.to_string(), *l)).collect::<Vec<_>>();
        // Neither uses nor prose; PowerShell is not known to the engine (docs/architecture/go-to-file.md).
        assert_eq!(all, [at("src/W.cs", &[2, 3]), at("src/w.rs", &[2, 4]), at("src/w.ts", &[2, 3, 5, 6])].concat());
        drop(i);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_closest_name_comes_first() {
        let d = tree("defrank");
        std::fs::write(d.join("src/a.rs"), "fn restored() {}\nfn store_all() {}\n".to_string() + &"fn my_store() {}\n".repeat(200)).unwrap();
        std::fs::write(d.join("src/z.rs"), "fn store(store: Store) {}\n").unwrap();
        let i = open(&d, false);
        until("text index", || !i.busy() && i.text_ready());
        let f = i.definitions(" store ", 5, LONG).unwrap();
        let first: Vec<_> = f.items.iter().take(2).map(|x| (x.p.as_str(), x.l.unwrap())).collect();
        assert_eq!(first, [("src/z.rs", 1), ("src/a.rs", 2)]);
        assert_eq!((f.items.len(), f.more, f.cut), (5, true, false));
        // Only the name is marked, not the parameter.
        assert_eq!(f.items[0].h, [(3, 8)]);
        drop(i);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn text_follows_changes_and_one_file_does_not_fill_the_list() {
        let d = tree("greps");
        std::fs::write(d.join("src/many.txt"), "repeated\n".repeat(500)).unwrap();
        std::fs::write(d.join("docs/one.md"), "repeated once\n").unwrap();
        let i = open(&d, false);
        until("text index", || !i.busy() && i.text_ready());
        let f = i.grep("repeated", 100, LONG).unwrap();
        assert_eq!((f.items.len(), f.cut, f.more), (PER_FILE + 1, false, true));
        std::fs::write(d.join("docs/one.md"), "now with changedword\n").unwrap();
        until("changed text", || hits(&i, "changedword") == [("docs/one.md".to_string(), 1)]);
        drop(i);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_cloud_folder_is_never_read_for_text() {
        let d = tree("greploud");
        let i = open(&d, true);
        until("scan", || !i.busy());
        assert!(hits(&i, "text").is_empty() && defined(&i, "text").is_empty());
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
