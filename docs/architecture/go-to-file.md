# Go to file

The Ctrl+G popup (`goToFile`): fuzzy file search and text search (`/text`) over an index in memory, with a preview. Epic zemires/zemires-pwshCommander#314; why it is built this way, with measurements: [the design](../design/specs/2026-12-25-go-to-file-design.md).

Part of the developer reference split out of [CLAUDE.md](../../CLAUDE.md); keep it current when the code changes.

## Helper process (`src-tauri/src/search`)

- The index lives in a child process: the app's own exe with `--search-helper` (`worker::SWITCH`, handled first in `lib.rs` `run`, before the log, WebView2 and Tauri). The release build has `panic = "abort"`, so a panic in the engine would otherwise end every terminal session.
- `worker.rs`, the child: JSON lines on its pipes (the format is in its header). One process holds one root, so closing an index is ending the process. It ends when its input closes, also when the app is killed.
- The engine is `fff-search` (`Full`), with its `libgit2` feature: without it every folder counts as one outside git, and dotfiles are left out. Its watcher follows changes; it misses files created between the first walk and the watcher's start, so `Full::open` rescans once when the watcher is ready.
- Text (`Full::grep`, a query with a `budget` in ms): the engine's content index narrows down the files, which are then read. The text is passed to the engine unparsed, else it takes `!x`, `src/` or `*.rs` for filters. Smart case, at most `PER_FILE` matches of a file, files up to 10 MB, no UTF-16. The reply's `cut` says the budget ran out before all files were searched, `more` that there may be more matches. Until `text_ready` a search works but reads the files, and the reply says `busy`.
- `names.rs`, for cloud folders: the engine opens files (git's own, ignore files, those of an unknown type), and opening an online-only file downloads it. This only lists folders. So `.gitignore` does not apply there (`.git` and `node_modules` are left out by name), and nothing watches; Ctrl+R and a terminal command list again.
- `history.rs`: which files were opened, in `%LOCALAPPDATA%\pwshCommander\opened.json` (at most 1000 files, 20 openings each, 30 days). A file in a linked work tree is kept under its path in the main checkout, so all work trees share one history. The host reads it again when the file changed and sends the helper the entries below its root with the next query (`opened`); clearing deletes the file and works the same way. The score (5 per opening, half after 10 days, at most 50) is put on the engine's files before each search (`score_opened`), which adds that many percent to a match. Not the engine's own usage database: on Windows that looks up the real path of every indexed file with each scan.
- An empty input (`suggested`): up to `RECENT` files opened last, then those changed in git, the last written first; without either, any files. `g` is a file's git state, on every row; a cloud folder has none.
- `host.rs`, the app's side (`SearchHost`): the first query for a root starts the helper; another root, `IDLE` (10 minutes) without a query, `Stop-PcFileIndex` and the app's end close it. A helper that died or does not answer within 30 s gives an error, and the next query starts a new one. The host itself decides on names only (`place::is_cloud`), whatever the page says.
- `place.rs`: what a folder may be indexed as; the first that applies counts: `cloud` (a Cloud Files sync root, `CfGetSyncRootInfoByPath`, or Google Drive's drive by its label), `network`, `drive`, `git` (the nearest folder with a `.git`), `folder`.
- Commands: `search_place(path)`, `search_query(root, text, limit, rescan, budget)`, `search_opened(path)`. Everything else goes through the cmdlets below.
- Tests: in the modules, and `src-tauri/tests/search.rs` with the real process.

## Commands in the terminal

- `Get-`, `Start-`, `Update-`, `Stop-PcFileIndex` and `Clear-PcFileHistory` (`FileIndexCmdlets.cs`; for users: [plugins.md](../plugins.md)).
- The index belongs to the app, so a cmdlet asks: the event `indexAsk` (`ask`, `op`, `path`) goes to `sessions.rs` `answer_index`, which runs `search::index_op` off the event thread and answers with the bridge op `index`. The pipeline thread waits for it, and Ctrl+C ends the wait. The page takes no part. It only gets the event `index` with the folder after a start or stop (`onIndex`); a folder named in the terminal counts as agreed to.
- `Get-PcFileIndex` is no use of the index: it does not put off closing it.
- The app shows its own index actions as these commands (`echoIndex`): the search that opened an index (`started` in the reply), Ctrl+R, closing before a rename, and Settings' "Clear history". Searches, their repeats and closing after 10 minutes are not shown.
- The popup never waits for the terminal: the first search opens the index, and `Start-PcFileIndex` then finds it open. While another command runs, Ctrl+R reads at once and the commands are held in the page until the prompt (`gotoHeld`), not queued in the bridge: there a folder left meanwhile would be opened again.

## Page

- `store/goto.ts` (`state.goto`), `lib/goto.ts` (pure), `GoToFile.tsx`. Only Ctrl+G and `Start-PcFileIndex` start an index.
- Git work trees and cloud folders are indexed at once, others after Enter on a question (`startPlace`). A folder agreed to is not asked about again until the app closes (`gotoAgreed`), and folders below it use its index.
- One query is on its way at a time; what is typed meanwhile follows it. While the reply says `busy` (index being built or renewed), the search repeats every 250 ms, keeping the cursor on its file.
- What is typed (`parseAsked`): `/text` finds text in files, from three letters on; `name:120` a file to open at a line; all else file names. In a cloud folder there is no text search, since it would download the files.
- A text search gets 100 ms; if that was not enough for all files, the same text is searched for once more with 1.5 s, so that "no file has this text" is true. If even that is cut, the popup says so.
- A `prompt` event sets `gotoStale`: the next query asks for a rescan, answered from the present index meanwhile. Not the prompt after the page's own index command (`gotoEchoes`).
- What counts as opened (`noteOpened`): F3, F4 and Enter on a file on disk in a panel, the list popup or this popup. Not stepping through files in the viewer, and not files opened from the terminal. A new way to open a file should call it.
- **Renames:** Windows refuses to rename or move an indexed git work tree, and any folder above a watched one (a plain folder that is itself the root can be renamed; measured on NTFS and ReFS). `releaseIndex(paths, then)` runs `Stop-PcFileIndex` before the app renames, moves, pastes a cut or deletes such a folder. Commands typed in the terminal are not covered: there such a `Rename-Item` fails until `Stop-PcFileIndex`. A new operation that moves or deletes paths has to go through `releaseIndex`.
- Keys: Enter goes to the file in the active panel, F3/Alt+F3 view (PgUp/PgDn step through the results, Esc comes back), F4 edits, Ctrl+Enter puts the path on the command line, Alt+F7 shows the results in the list popup, Ctrl+R reads again. The user's keys for the same actions work too.
- At a line (a text match, or `name:120`): the preview marks it and scrolls there, F3 opens the viewer there (`ViewerDialog.line`, with the text in its find box) and F4 the editor, when its command has `{line}` (`editCmd`).
- Preview: the `read` op (128 KB) and `lib/highlight.ts`, 80 ms after the cursor rests; a line further down is read around its byte offset with `readRange` (`loadPreview`). None in cloud folders, where reading may download.
