// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! Go to file (Ctrl+G): fuzzy search over the files of one folder tree, from an index in memory
//! (docs/architecture/go-to-file.md). The index lives in a helper process (`worker.rs`), a child of the app that
//! `host.rs` starts, asks and ends; `place.rs` decides what a panel's folder may be indexed as.
pub mod history;
pub mod host;
pub mod names;
pub mod place;
pub mod worker;

use serde_json::Value;
use tauri::State;

use crate::applog;
use host::{Ask, Info, SearchHost};
use place::Place;

/// The most text a query may have; what is typed into the popup is a few words.
pub const MAX_TEXT: usize = 1000;
pub const MAX_LIMIT: usize = 1000;
/// The longest a text search may take (ms); others wait for it.
pub const MAX_BUDGET: u64 = 2000;

fn check(text: &str, limit: usize, budget: Option<u64>) -> Result<(), String> {
    let no_time = budget.is_some_and(|ms| ms == 0 || ms > MAX_BUDGET);
    if text.len() > MAX_TEXT || limit == 0 || limit > MAX_LIMIT || no_time {
        return Err("Not a valid search".into());
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    // Off the command threads: a network folder may answer slowly.
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/// What Go to file would index for this folder, and whether to ask first.
#[tauri::command]
pub async fn search_place(path: String) -> Result<Place, String> {
    blocking(move || place::place(&path)).await?
}

/// Searches the files below `root`, by name or with `budget` (ms) for text in them, or for definitions; the first query (or one after the
/// helper ended) starts the index.
#[tauri::command]
pub async fn search_query(
    host: State<'_, SearchHost>,
    root: String,
    text: String,
    limit: usize,
    rescan: bool,
    budget: Option<u64>,
    definitions: bool,
) -> Result<Value, String> {
    applog::checked("search_query", check(&text, limit, budget))?;
    let host = host.inner().clone();
    blocking(move || host.query(&root, &Ask { text, limit, rescan, budget, definitions })).await?
}

/// Notes that a file was opened (shown, edited, started), which ranks it higher.
#[tauri::command]
pub async fn search_opened(host: State<'_, SearchHost>, path: String) -> Result<(), String> {
    let file = std::path::PathBuf::from(path);
    if !file.is_absolute() {
        return Err("Not a full path".into());
    }
    let host = host.inner().clone();
    blocking(move || {
        if file.is_file() {
            history_step(host.history().record(&file))?;
        }
        Ok(())
    })
    .await?
}

/// What an index cmdlet asked for (`indexAsk`, bridge/PwshCommander.Bridge/FileIndexCmdlets.cs): the open index after
/// it, None when there is none. Blocks.
pub fn index_op(host: &SearchHost, op: &str, path: Option<&str>) -> Result<Option<Info>, String> {
    match op {
        "get" => host.info(),
        "start" => host.start(path.unwrap_or_default()).map(Some),
        "update" => host.rescan().map(Some),
        "stop" => {
            host.stop();
            Ok(None)
        }
        "clear" => history_step(host.history().clear()).map(|()| None),
        _ => Err(format!("Unknown index operation: {op}")),
    }
}
fn history_step(r: std::io::Result<()>) -> Result<(), String> {
    r.map_err(|e| {
        applog::log(applog::Level::Warn, "search_failed", [vec![("step", "history".into())], applog::io_error(&e)].concat());
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_has_limits() {
        assert!(check("main.rs", 100, None).is_ok());
        assert!(check("", 1, Some(100)).is_ok());
        assert!(check(&"x".repeat(MAX_TEXT + 1), 100, None).is_err());
        assert!(check("x", 0, None).is_err());
        assert!(check("x", MAX_LIMIT + 1, None).is_err());
        assert!(check("x", 1, Some(0)).is_err());
        assert!(check("x", 1, Some(MAX_BUDGET + 1)).is_err());
    }
}
