// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! Which files were opened, for Go to file: `%LOCALAPPDATA%\pwshCommander\opened.json`. A file in a linked git work
//! tree is kept under its path in the main checkout, so all work trees share one history. Not the engine's own
//! database: on Windows that looks up the real path of every indexed file with each scan, and clearing it means
//! deleting files the helper has open.
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::place::work_tree;
use crate::files::write_atomic;

const DAY: u64 = 24 * 60 * 60;
/// Openings older than this do not count.
const KEEP: u64 = 30 * DAY;
/// An opening counts half after this.
const HALF: f64 = 10.0 * DAY as f64;
const MAX_FILES: usize = 1000;
/// Openings kept of one file: more do not rank it higher.
const MAX_TIMES: usize = 20;
/// The engine adds this many percent to a match's score, for each opening and at most.
const PER_OPENING: f64 = 5.0;
const MOST: f64 = 50.0;

#[derive(Serialize, Deserialize)]
struct Entry {
    path: String,
    /// Unix seconds, oldest first.
    times: Vec<u64>,
}

/// A file below an index's root that was opened: its path with `/`, how much that counts, and when it was last.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Opened {
    pub p: String,
    pub score: i16,
    pub last: u64,
}

/// Changes whenever the file does; None without one.
pub type Stamp = Option<(SystemTime, u64)>;

pub struct History {
    file: PathBuf,
    /// Reading, changing and writing the file is one step.
    lock: Mutex<()>,
}

impl History {
    pub fn new(file: PathBuf) -> History {
        History { file, lock: Mutex::default() }
    }

    pub fn stamp(&self) -> Stamp {
        let m = std::fs::metadata(&self.file).ok()?;
        Some((m.modified().ok()?, m.len()))
    }

    /// None when there is no history or it cannot be read: it then starts anew.
    fn load(&self) -> Vec<Entry> {
        std::fs::read_to_string(&self.file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    pub fn record(&self, path: &Path) -> std::io::Result<()> {
        self.record_at(path, now())
    }

    fn record_at(&self, path: &Path, now: u64) -> std::io::Result<()> {
        let key = shared(&true_case(path)).display().to_string();
        let _one = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.load();
        match all.iter_mut().find(|e| same(&e.path, &key)) {
            Some(e) => e.times.push(now),
            None => all.push(Entry { path: key, times: vec![now] }),
        }
        for e in &mut all {
            e.times.retain(|t| t + KEEP > now);
            let extra = e.times.len().saturating_sub(MAX_TIMES);
            e.times.drain(..extra);
        }
        all.retain(|e| !e.times.is_empty());
        all.sort_by_key(|e| std::cmp::Reverse(e.times.last().copied()));
        all.truncate(MAX_FILES);
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        write_atomic(&self.file, &serde_json::to_string(&all)?)
    }

    pub fn clear(&self) -> std::io::Result<()> {
        let _one = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        match std::fs::remove_file(&self.file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// The opened files below `root`, the last one first.
    pub fn below(&self, root: &Path) -> Vec<Opened> {
        self.below_at(root, now())
    }

    fn below_at(&self, root: &Path, now: u64) -> Vec<Opened> {
        let base = shared(root).display().to_string();
        let base = format!("{}\\", base.trim_end_matches('\\'));
        let mut out: Vec<Opened> = self
            .load()
            .into_iter()
            .filter_map(|e| {
                let p = e.path.get(base.len()..).filter(|_| same(&e.path[..base.len()], &base))?.replace('\\', "/");
                let count: f64 = e.times.iter().filter(|t| *t + KEEP > now).map(|t| 0.5f64.powf(now.saturating_sub(*t) as f64 / HALF)).sum();
                let score = (count * PER_OPENING).clamp(1.0, MOST).round() as i16;
                (count > 0.0).then_some(Opened { p, score, last: e.times.last().copied().unwrap_or(0) })
            })
            .collect();
        out.sort_by_key(|o| std::cmp::Reverse(o.last));
        out
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn same(a: &str, b: &str) -> bool {
    a == b || a.to_lowercase() == b.to_lowercase()
}

/// The path as it is spelled on disk (`cd SRC` gives panels a folder in capitals): the index knows only that one.
/// A path through a link or a mapped drive stays as it is.
fn true_case(path: &Path) -> PathBuf {
    let Some(real) = std::fs::canonicalize(path).ok().map(|p| p.display().to_string()) else { return path.into() };
    let real = match real.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"),
        None => real.strip_prefix(r"\\?\").unwrap_or(&real).to_string(),
    };
    if same(&real, &path.display().to_string()) { real.into() } else { path.into() }
}

/// `path`, for one in a linked work tree the same path in the main checkout.
fn shared(path: &Path) -> PathBuf {
    let Some(tree) = work_tree(path) else { return path.into() };
    match (main_checkout(&tree), path.strip_prefix(&tree)) {
        (Some(main), Ok(rest)) if !rest.as_os_str().is_empty() => main.join(rest),
        (Some(main), Ok(_)) => main,
        _ => path.into(),
    }
}

/// The main checkout of a linked work tree, whose `.git` is a file that names its git folder; that folder's
/// `commondir` leads to the repository's. A submodule has no `commondir`: it is a tree of its own.
fn main_checkout(tree: &Path) -> Option<PathBuf> {
    let git = tree.join(".git");
    if !git.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(git).ok()?;
    let own = tree.join(text.strip_prefix("gitdir:")?.trim());
    let common = own.join(std::fs::read_to_string(own.join("commondir")).ok()?.trim());
    let common = plain(&common);
    // A bare repository has no checkout: its own folder is the shared name.
    Some(if common.file_name().is_some_and(|n| n == ".git") { common.parent()?.into() } else { common })
}

/// Without `.` and `..`, and with `\` only.
fn plain(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            std::path::Component::ParentDir => _ = out.pop(),
            std::path::Component::CurDir => {}
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pwshcmd-history-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        // Spelled as on disk, as the panels have it.
        true_case(&d)
    }

    fn write(p: &Path) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, "x").unwrap();
    }

    fn names(h: &History, root: &Path, at: u64) -> Vec<String> {
        h.below_at(root, at).into_iter().map(|o| o.p).collect()
    }

    #[test]
    fn the_last_opened_comes_first_and_old_ones_are_forgotten() {
        let d = folder("order");
        let h = History::new(d.join("data/opened.json"));
        let root = d.join("root");
        for f in ["src/A.ts", "src/b.ts", "../rootless/c.ts"] {
            write(&root.join(f));
        }
        assert!(h.below_at(&root, 1000).is_empty());
        let t = 100 * DAY;
        h.record_at(&root.join(r"src\A.ts"), t).unwrap();
        h.record_at(&root.join(r"src\b.ts"), t + 1).unwrap();
        h.record_at(&d.join(r"rootless\c.ts"), t + 2).unwrap();
        assert_eq!(names(&h, &root, t + 3), ["src/b.ts", "src/A.ts"]);
        // The same file however it was typed, kept as it is on disk.
        h.record_at(&PathBuf::from(root.join("SRC").join("a.TS").display().to_string()), t + 4).unwrap();
        let below = h.below_at(&root, t + 5);
        assert_eq!((below[0].p.as_str(), below[0].score, below[1].score), ("src/A.ts", 10, 5));
        // Half after ten days, gone after thirty.
        assert_eq!(h.below_at(&root, t + 10 * DAY)[0].score, 5);
        assert!(names(&h, &root, t + 31 * DAY).is_empty());
        h.record_at(&root.join(r"src\b.ts"), t + 31 * DAY).unwrap();
        assert_eq!(h.load().len(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn many_openings_have_limits() {
        let d = folder("limits");
        let h = History::new(d.join("opened.json"));
        for i in 0..40 {
            h.record_at(&d.join("a.ts"), 1000 + i).unwrap();
        }
        assert_eq!(h.load()[0].times.len(), MAX_TIMES);
        assert_eq!(h.below_at(&d, 1040)[0].score, MOST as i16);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn clearing_and_a_broken_file() {
        let d = folder("clear");
        let h = History::new(d.join("opened.json"));
        h.clear().unwrap();
        assert_eq!(h.stamp(), None);
        h.record(&d.join("a.ts")).unwrap();
        assert!(h.stamp().is_some());
        h.clear().unwrap();
        assert!(h.stamp().is_none() && h.below(&d).is_empty());
        std::fs::write(d.join("opened.json"), "{ not json").unwrap();
        assert!(h.below(&d).is_empty());
        h.record(&d.join("a.ts")).unwrap();
        assert_eq!(h.below(&d).len(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn work_trees_share_the_history_of_the_main_checkout() {
        let d = folder("trees");
        let (main, linked, sub) = (d.join("main"), d.join("linked"), d.join(r"main\sub"));
        for f in ["main/src/a.ts", "linked/src/a.ts", "main/sub/s.ts"] {
            write(&d.join(f));
        }
        std::fs::create_dir_all(main.join(r".git\worktrees\linked")).unwrap();
        std::fs::write(main.join(r".git\worktrees\linked\commondir"), "../..\n").unwrap();
        let named = main.join(r".git\worktrees\linked").display().to_string().replace('\\', "/");
        std::fs::write(linked.join(".git"), format!("gitdir: {named}\n")).unwrap();
        std::fs::create_dir_all(main.join(r".git\modules\sub")).unwrap();
        std::fs::write(sub.join(".git"), "gitdir: ../.git/modules/sub\n").unwrap();
        let h = History::new(d.join("opened.json"));
        h.record(&linked.join(r"src\a.ts")).unwrap();
        assert_eq!(h.below(&main)[0].p, "src/a.ts");
        assert_eq!(h.below(&linked)[0].p, "src/a.ts");
        h.record(&sub.join("s.ts")).unwrap();
        assert_eq!(h.below(&sub)[0].p, "s.ts");
        let _ = std::fs::remove_dir_all(&d);
    }
}
