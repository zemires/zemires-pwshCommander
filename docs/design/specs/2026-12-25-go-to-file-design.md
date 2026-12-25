# Go to file: indexed search with preview

Status: 2026-12-25, epic #314. The engine was tried out (results below). Decided by the owner: the index runs in a helper
process. Steps 1 (files by name, #307, #308, #309), 2 (text, #310) and 3 (recent and changed files #311, definitions #312) are built, see [go-to-file.md](../../architecture/go-to-file.md);
what came out differently is under [Changes while building](#changes-while-building).

A popup for developers: type a few letters, get the file, see its content. It opens on the repository of the active panel,
finds files by fuzzy path and by content, and shows the match in a preview. Alt+F7 (Find files) stays the thorough search:
archives, ignored files, any folder, results in `$found`.

## Proposal

| # | Question | Proposal |
|---|---|---|
| 1 | Engine | **`fff-search`** (Rust, MIT), pinned `=0.12.1`, features `ripgrep` and `libgit2` |
| 2 | Where it runs | **Decided:** a **helper process**, a child of the app: the same exe with a switch, one per window, JSON lines over its pipes |
| 3 | What is indexed | The git work tree of the active panel's folder; outside git, only the current folder and after asking ([flow](#starting-updating-and-closing-the-index)) |
| 4 | Storage | Memory only. Usage history (which files were opened) is a small database in `%LOCALAPPDATA%\pwshCommander` |
| 5 | Key | `Ctrl+G`, action `goToFile`: free in the shipped `keys.ps1` (`Ctrl+P` is `dirToCmd`). The F3 viewer keeps its own Ctrl+G |

## Trial

Measured 2026-12-25 on the owner's machine (24 threads, Windows Defender on) with throwaway programs, not committed.
"Small" is a clone of this repository (696 files). "Large" is 105,993 source files: the local cargo cache, three times.
Searches are typed letter by letter; text searches start at three letters.

### Speed and memory (warm file cache)

| | Small | Large |
|---|---|---|
| File names searchable after | 44 ms | 377 ms |
| Content index and watcher ready after | 65 ms | 2.0 s |
| File search, median / slowest | 0.1 / 0.6 ms | 2.3 / 6.5 ms |
| Text search, median / slowest | 1.0 / 4.4 ms | 14 / 48 ms |
| Private memory after searching (peak) | 9 MB (12) | 102 MB (230) |

The content index is worth having: without it, a text with no match took 1.2 s on the large tree, with it 15 ms.

**First read of files is much slower.** On about 12,000 files that had never been opened, building the content index took 9.5 s,
against 0.2 s when repeated. The alternative below pays the same on its first text search (6.7 s). File names are
searchable at once either way, so the popup must say that text search is still being prepared.

### Behaviour

| Test | Result |
|---|---|
| Write, truncate, replace, delete during searches | 4,300 operations, none refused |
| Rename a subfolder during searches | 4 % refused at first with one search running, 10 % with three; a retry succeeded within 27 ms (259 ms at worst, with other tests running). Without an index: none of 4,812 |
| **Rename the indexed root folder** | **Refused as long as the watcher runs**; works once the index is closed (0.2 ms). Deleting the root works |
| New, changed, renamed, deleted file seen | 50–85 ms |
| 6,000 files created, then deleted | In step after 1.4 s and 0.04 s, nothing missing or stale |
| `git checkout` over 150 commits | In step after 1 s (to 158 files) and **4.5–5 s** (back to 696), nothing missing or stale |
| **File created while the first index is built** | **Never found.** An explicit rescan finds it (0.4 s on 12,000 files) |
| Odd queries: 2,742 random and hand-picked ones, each in four search modes | No panic |

Memory mapping, a worry beforehand, is not used on Windows for searching.

### Size

Linked alone with the app's release settings: 7.2 MB, 2.0 MB compressed (6.1 / 1.5 MB without `libgit2`). The installed app
is 9.3 MB. The real increase should be smaller, because the app already contains some of the same crates; not measured.

`libgit2` is needed: without it the library takes every folder for a non-git one and leaves out dotfiles such as
`.github/workflows`, as the first trial runs showed.

### Alternatives

- **`ignore` + `nucleo-matcher` + ripgrep's crates:** 1.7 MB (0.6 MB compressed), file search as fast (2.6 ms median on
  the large tree), 26 MB of memory. But we would write the watcher, usage ranking and any content index ourselves; a text
  with no match took 1.0 s on the large tree. This is the fallback if `fff-search` disappoints: the protocol below does not
  depend on the engine.
- **tgrep:** a separate server with an index on disk, no fuzzy file ranking. Not tried.
- **Windows Search:** has nothing indexed on `J:`, and searches words rather than code. Rejected.

## Rules that follow from the trial

1. **Rescan once when the watcher is ready**, to close the gap during the first index.
2. **Rescan when the popup opens** if a command ran in the terminal since the last scan (the `prompt` event), showing the
   present index meanwhile. This hides the lag after a checkout.
3. **Let go of the root.** Close the index before the app itself renames or moves the root or a folder above it, and after
   10 minutes without use. Commands typed in the terminal cannot be foreseen: while an index is open, `Rename-Item` on the
   root fails with "Access is denied". To limit this, only the last root used stays open.
4. **Never download cloud files.** The library has no check for online-only files, and its binary check opens files
   normally (read in the source, not tried). In a cloud folder, index names only, with no content index or watcher, until a
   test shows more is safe. `CloudFiles.NeedsDownload` has the attribute rules; the same test is needed in Rust.
5. **No network shares or drive roots** by themselves: the popup offers to index them.
6. **A panic must not close the app.** The release build has `panic = "abort"`, the library is young and has `unsafe` code in
   26 files. Hence the helper process (decided 2026-12-25; inside the app would be less code, but a panic would close every
   terminal session): if it dies, the popup says so and starts it again, and the terminal sessions live on.
   It also gives all memory back when it ends.

## Starting, updating and closing the index

`Ctrl+G` (`goToFile`) is the only trigger. Starting the app, browsing into a repository or restoring a session indexes nothing: it
would cause disk activity nobody asked for and block renaming the folder from the terminal.

**Starting.** The active panel's folder decides; the first row that applies counts:

| Active panel is in | `Ctrl+G` |
|---|---|
| An archive, or a provider other than FileSystem (registry, `Az:`, `S3:`…) | Not available; says so, and names Alt+F7 where that works |
| A cloud folder (OneDrive…), also a repository in one | Opens with file names only (rule 4) |
| A network share or a drive root, also a repository there | Asks first, with a warning that it may take long |
| A git work tree, any folder in it | Indexes the whole work tree from its root, without asking |
| Any other local folder | Asks first: "Not a git repository. Enter indexes `D:\Projects`" |

- The question is shown in the popup in place of the results: Enter starts, Esc closes. A folder agreed to is not asked about again until the
  app closes; nothing is remembered on disk.
- In a folder below the root of the open index, that index is used.

**While it is built.** The popup opens at once and takes input. File names are searchable first (44–377 ms in the trial), text once
the status line no longer says "preparing text search…" (up to 2 s in the trial, 9.5 s for 12,000 files never opened before). Esc closes only the
popup: indexing goes on, and the next `Ctrl+G` finds the index ready.

**Updating.**

- The watcher picks up changes while the index is open, whether the popup shows or not.
- Rescans: once when the watcher is ready (rule 1), when the popup opens after a terminal command (rule 2), and with Ctrl+R in the popup.

**Closing.** The index is dropped:

- after 10 minutes without use (no popup open, no query)
- when `Ctrl+G` opens another root: only one stays open
- before the app renames or moves the root or a folder above it (rule 3)
- when the app closes

Only the history of opened files is kept, so the next start indexes again.

## The popup

- One input, the results on the left, the preview on the right (below, in a narrow window). It lies over the panels like the list
  popup and uses `lib/cursor.ts`.
- What is typed decides the search:
  - `sess store`: files, fuzzy over the path, words in any order
  - `/coalesce`: text in files
  - `@PwshSession`: definitions only (the library knows them for the common languages)
  - `sessions.rs:120`: the file at a line
- Empty input: files opened recently, then files changed in git.
- Rows: name, folder, git state; for text searches also the line number and the line, with the match marked.
- Keys: Enter goes to the file in the active panel, F3 views, F4 edits, Ctrl+Enter puts the path on the command line, Alt+F7
  sends the results to the list popup, Ctrl+R rescans, Esc closes. All but Ctrl+R and Esc are ordinary commands or existing actions.
- F4 at a line needs a new `{line}` placeholder in the `editor` setting (`editCmd` in `lib/ps.ts`); without it the file opens at the
  top, as today.
- Preview: the `read` op and `lib/highlight.ts`, 80 ms after the cursor rests; an answer for an earlier row is dropped. A match beyond
  the part `read` returns needs a read around its offset (`readRange`; the engine gives the byte offset).
- Status line: file count, "preparing text search…", time taken.

## Parts

- `src-tauri/src/search/`: `worker.rs` (the child: engine and rules 1–2), `host.rs` (starts it, restarts it, rule 3).
- App commands `search_open {root}`, `search_query {id, text, limit}`, `search_close`, declared in `build.rs` and `capabilities/main.json`.
  `guard.rs` checks lengths and that the root is an existing folder. A newer query aborts the running one.
- Text searches get a time budget (100 ms), then report that there may be more.
- Renderer: `GoToFile.tsx`, `store/goto.ts`, `lib/goto.ts` (parsing the input, pure).
- Log: fixed events only (index opened with file count and time, worker restarted), never a path or a query.
- `pnpm notices` must cover the new crates. `libgit2` itself is GPLv2 **with a linking exception**, which permits linking it
  into a program under other terms; its text belongs in the notices.

## Tests

- Unit: which start applies to a folder (the table above), input parsing, dropping late answers, `{line}`.
- Rust: rules 1–4 on temporary folders; the worker killed in the middle of a query.
- Before release: the trial's checkout and rename tests against the real worker.

## Steps

1. Worker, files by name, preview, go to / view / edit.
2. Text search with jump to line, `{line}` for editors.
3. Recent and changed files, definitions.
4. Later: pinned folders, the index for the agent pane's search tools, `Find-PcItem -Indexed`.

## Changes while building

- **Cloud folders have their own name list**, not the engine's. Even without content index and watcher the engine reads the start of
  files of an unknown type, and git's files, which would download them. The list only reads folders; `.gitignore` does not apply there.
- **One process per index.** Closing an index ends the helper, so there is no close message, and all memory comes back.
- **Commands:** `search_place`, `search_query` (starts the index too) and `search_release`, in place of `search_open` and `search_close`.
- **Cmdlets control the index** (#318), and the popup's own index actions show as them in the terminal. `search_release` is gone: the app runs `Stop-PcFileIndex`,
  as the user can before `Rename-Item`, which settles open decision 2.
- **Text is searched for literally:** the engine's own parser takes `!x`, `src/` or `*.rs` for filters. Patterns can come later.
- **Two time budgets for text:** 100 ms, then once 1.5 s when that did not reach all files.
- **Definitions are sorted by how well the name fits**, since the engine gives them file by file. It does not know PowerShell; the popup says so when nothing is found.
- **Deleting and pasting a cut** close the index too, not only renaming and moving.
- **No preview in cloud folders:** reading the file may download it.

## Open decisions

1. `Ctrl+G`, or `Ctrl+P` as in VS Code with `dirToCmd` moved elsewhere.
2. Is it acceptable that the root of an open index cannot be renamed from the terminal? Otherwise: no watcher, and a rescan at each opening
   (about 0.1 s here, 2 s on 100,000 files).

## Not tested

Cloud and network folders, rotating disks, battery and idle CPU use, days of running, and other machines.
- **The history is a small JSON file of the app**, not the engine's database. On Windows the engine looks up the real path of every
  indexed file with each scan to find its history, and clearing it means deleting files a helper has open. The app also records files
  opened while no index runs.
