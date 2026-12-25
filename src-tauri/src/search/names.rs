// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! File names of a cloud folder. The engine opens files (git's own, ignore files, those of an unknown type), and
//! opening an online-only file downloads it; this only lists folders. So .gitignore does not apply here: `.git` and
//! `node_modules` are left out by name.
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;

use neo_frizbee::{Config, Matcher};

use super::history::Opened;
use super::worker::{Item, OPENED};

const SKIPPED: [&str; 2] = [".git", "node_modules"];
/// A whole cloud drive may hold millions of files.
const MAX_FILES: usize = 500_000;

struct File {
    path: String,
    size: u64,
    modified: u64,
}

#[derive(Default)]
struct Shared {
    files: RwLock<Vec<File>>,
    scanning: AtomicBool,
}

pub struct Names {
    root: std::path::PathBuf,
    shared: Arc<Shared>,
    /// What was opened below the root, the last one first.
    pub opened: Vec<Opened>,
}

impl Names {
    pub fn open(root: &Path) -> Names {
        let n = Names { root: root.to_path_buf(), shared: Arc::default(), opened: vec![] };
        n.rescan();
        n
    }

    /// Lists the folder again in the background; until it is done, the present names stay.
    pub fn rescan(&self) {
        if self.shared.scanning.swap(true, Ordering::AcqRel) {
            return;
        }
        let (root, shared) = (self.root.clone(), self.shared.clone());
        std::thread::spawn(move || {
            let mut files = Vec::new();
            walk(&root, "", &mut files);
            files.sort_by(|a, b| a.path.cmp(&b.path));
            *shared.files.write().unwrap_or_else(|e| e.into_inner()) = files;
            shared.scanning.store(false, Ordering::Release);
        });
    }

    pub fn busy(&self) -> bool {
        self.shared.scanning.load(Ordering::Acquire)
    }

    /// The best matches, how many there are, and how many files.
    pub fn search(&self, text: &str, limit: usize) -> (Vec<Item>, usize, usize) {
        let files = self.shared.files.read().unwrap_or_else(|e| e.into_inner());
        let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        // Every word has to match somewhere in the path, in any order.
        let mut scores: Vec<Option<u32>> = vec![Some(0); files.len()];
        for word in text.split_whitespace() {
            let mut next = vec![None; files.len()];
            for m in Matcher::new(word, &Config::default()).match_list(&paths) {
                let i = m.index as usize;
                next[i] = scores[i].map(|s| s + u32::from(m.score) + in_name(paths[i], word));
            }
            scores = next;
        }
        let opened = |o: &Opened| files.binary_search_by(|f| f.path.as_str().cmp(&o.p)).ok();
        if text.is_empty() && self.opened.iter().any(|o| opened(o).is_some()) {
            let items = self.opened.iter().filter_map(opened).take(limit).map(|i| Item { w: Some(OPENED.into()), ..item(&files[i]) });
            return (items.collect(), files.len(), files.len());
        }
        for o in &self.opened {
            if let Some(Some(s)) = opened(o).map(|i| &mut scores[i]) {
                *s += u32::from(o.score.unsigned_abs());
            }
        }
        let mut found: Vec<(u32, usize)> = scores.iter().enumerate().filter_map(|(i, s)| s.map(|s| (s, i))).collect();
        // Equal scores: the shorter path first, then by name.
        found.sort_by_key(|&(s, i)| (std::cmp::Reverse(s), paths[i].len(), i));
        let items = found
            .iter()
            .take(limit)
            .map(|&(_, i)| item(&files[i]))
            .collect();
        (items, found.len(), files.len())
    }
}

fn item(f: &File) -> Item {
    Item { p: f.path.clone(), s: f.size, m: f.modified, ..Default::default() }
}

/// A word found as it is in the file's name counts more than one spread over its folders.
fn in_name(path: &str, word: &str) -> u32 {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    if name.contains(&word.to_lowercase()) { 40 } else { 0 }
}

/// Folder listings only: no file is opened. Links are not followed; a cloud folder's own reparse tag is no link.
fn walk(dir: &Path, prefix: &str, out: &mut Vec<File>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if out.len() >= MAX_FILES {
            return;
        }
        let (Ok(t), Ok(name)) = (e.file_type(), e.file_name().into_string()) else { continue };
        if t.is_symlink() || SKIPPED.contains(&name.as_str()) {
            continue;
        }
        let path = format!("{prefix}{name}");
        if t.is_dir() {
            walk(&e.path(), &format!("{path}/"), out);
        } else {
            // On Windows this comes with the listing, without opening the file.
            let (size, modified) = e
                .metadata()
                .map(|m| (m.len(), m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs())))
                .unwrap_or_default();
            out.push(File { path, size, modified });
        }
    }
}
