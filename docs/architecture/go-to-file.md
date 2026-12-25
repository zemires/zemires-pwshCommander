# Go to file

The Ctrl+G popup (`goToFile`): fuzzy file search over an index in memory, with a preview. Epic zemires/zemires-pwshCommander#314; why it is built this way, with measurements: [the design](../design/specs/2026-12-25-go-to-file-design.md).

Part of the developer reference split out of [CLAUDE.md](../../CLAUDE.md); keep it current when the code changes.

## Helper process (`src-tauri/src/search`)

- The index lives in a child process: the app's own exe with `--search-helper` (`worker::SWITCH`, handled first in `lib.rs` `run`, before the log, WebView2 and Tauri). The release build has `panic = "abort"`, so a panic in the engine would otherwise end every terminal session.
- `worker.rs`, the child: JSON lines on its pipes (the format is in its header). One process holds one root, so closing an index is ending the process. It ends when its input closes, also when the app is killed.
- The engine is `fff-search` (`Full`), with its `libgit2` feature: without it every folder counts as one outside git, and dotfiles are left out. No content index yet: text search is #310. Its watcher follows changes; it misses files created between the first walk and the watcher's start, so `Full::open` rescans once when the watcher is ready.
- `names.rs`, for cloud folders: the engine opens files (git's own, ignore files, those of an unknown type), and opening an online-only file downloads it. This only lists folders. So `.gitignore` does not apply there (`.git` and `node_modules` are left out by name), and nothing watches; Ctrl+R and a terminal command list again.
- `host.rs`, the app's side (`SearchHost`): the first query for a root starts the helper; another root, `IDLE` (10 minutes) without a query, `search_release` and the app's end close it. A helper that died or does not answer within 30 s gives an error, and the next query starts a new one. The host itself decides on names only (`place::is_cloud`), whatever the page says.
- `place.rs`: what a folder may be indexed as; the first that applies counts: `cloud` (a Cloud Files sync root, `CfGetSyncRootInfoByPath`, or Google Drive's drive by its label), `network`, `drive`, `git` (the nearest folder with a `.git`), `folder`.
- Commands: `search_place(path)`, `search_query(root, text, limit, rescan)`, `search_release(paths)`.
- Tests: in the modules, and `src-tauri/tests/search.rs` with the real process.

## Page

- `store/goto.ts` (`state.goto`), `lib/goto.ts` (pure), `GoToFile.tsx`. Ctrl+G is the only thing that starts an index.
- Git work trees and cloud folders are indexed at once, others after Enter on a question (`startPlace`). A folder agreed to is not asked about again until the app closes (`gotoAgreed`), and folders below it use its index.
- One query is on its way at a time; what is typed meanwhile follows it. While the reply says `busy` (index being built or renewed), the search repeats every 250 ms, keeping the cursor on its file.
- A `prompt` event sets `gotoStale`: the next query asks for a rescan, answered from the present index meanwhile.
- **Renames:** Windows refuses to rename or move a watched folder or one above it. `releaseIndex(paths, then)` closes the index before the app renames, moves, pastes a cut or deletes such a folder. Commands typed in the terminal are not covered: there `Rename-Item` on the root fails until the index closes. A new operation that moves or deletes paths has to go through `releaseIndex`.
- Keys: Enter goes to the file in the active panel, F3/Alt+F3 view (PgUp/PgDn step through the results, Esc comes back), F4 edits, Ctrl+Enter puts the path on the command line, Alt+F7 shows the results in the list popup, Ctrl+R reads again. The user's keys for the same actions work too.
- Preview: the `read` op (128 KB) and `lib/highlight.ts`, 80 ms after the cursor rests. None in cloud folders, where reading may download.
