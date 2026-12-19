# Disk usage (#33)

Status: design, decisions taken 2026-12-19 (owner). Plan to follow in `docs/design/plans/`.

The issue: folder sizes for the current folder (recursive, in the background), sorted, with proportional bars and percentages; navigate into folders and act on items like a normal list. Listed as a P2 tool in `2026-12-13-plugin-tools-design.md` ("list, `dirSize`").

## Decisions

| # | Question | Decision |
|---|---|---|
| 1 | Where it shows | A **fourth panel view** (`usage`), next to list / format / gallery in the panel header's view group. Not a `Du:` drive, not a list popup. |
| 2 | How sizes are computed | **One walk of the whole tree**, kept in memory: drilling down and back up is instant. Results stream in while it runs; it can be stopped. |
| 3 | Which size | **Size on disk** (allocated bytes). The logical size is in the tooltip. |
| 4 | Where it works | **File system only**: local disks and UNC shares. Zips, Azure:, S3:, plugin drives and other providers keep Space (`dirSize`). |
| 5 | When the walk starts | **When the panel enters the view.** The view is **not saved** in session.json: a restart never starts a large walk by itself. |
| 6 | Freshness | The app's own operations **adjust the tree** (subtract/add the items' known sizes up to the root). Changes made outside are picked up by **Ctrl+R** (`reread`), which walks again. |
| 7 | Files next to folders | **Mixed, sorted by size**, every item listed (no "small items" row). |
| 8 | Split core / plugin | The view and a **public cmdlet** `Get-PcFolderUsage` are core (plugin API 1.6, documented in `docs/plugins.md`); a small shipped **DiskUsage** plugin adds the key, toolbar button and menu entry. |

## Bridge

### `Get-PcFolderUsage` (new, `FolderUsage.cs`)

`Get-PcFolderUsage [-LiteralPath] <folder> [-Depth <n>] [-AsTree]`

- Walker (`FolderWalk`, shared with `Lister.DirSize`, so Space gets faster too): each folder is read with `GetFileInformationByHandleEx(FileFullDirectoryInfo)` on a handle opened with `FILE_LIST_DIRECTORY` and backup semantics, into a 64 KB buffer. One call returns many entries with both `EndOfFile` (logical length) and `AllocationSize` (size on disk), so no call per file. Hidden and system files are counted, reparse points (junctions, symlinked folders) are not followed and count as 0, and unreadable folders are skipped and counted (`Inaccessible`).
- Parallel: folders go into a shared work queue drained by `min(ProcessorCount, 8)` threads, each with its own buffer and totals, merged per folder node at the end of that folder. On a rotating disk (`IOCTL_STORAGE_QUERY_PROPERTY` → `IncursSeekPenalty`), 2 threads, since more seeks would make it slower. Network shares use the same 8 threads, because there the time goes into round trips.
- Size on disk is the entries' `AllocationSize`: cluster-rounded, ≈ 0 for OneDrive online-only placeholders and for small files kept inside the MFT. For compressed and sparse files it is the allocation, which can be slightly above `GetCompressedFileSize`. NTFS updates these fields in the folder's index lazily, so a file that is open and growing can show its older size until it is closed. Logical length is kept as well.

Measured 2026-12-19 on the owner's machine, warm cache, best of 2 (`scratchpad` benchmark, not committed):

| Variant | J:\zemires (396 k files, 68 k folders) | C:\Program Files (359 k files, 46 k folders) |
|---|---|---|
| Today's `DirSize` (.NET `FileSystemEnumerable`, 1 thread, logical size only) | 922 ms | 2198 ms |
| Today's walk plus `GetCompressedFileSize` per file (the naive size on disk) | 6405 ms | 15625 ms |
| Directory info, 1 thread (both sizes) | 969 ms | 2132 ms |
| Directory info, 4 threads | 294 ms | 714 ms |
| Directory info, 8 threads | **173 ms** | **457 ms** |
| Directory info, 16 threads | 127 ms | 580 ms |

So size on disk through the directory entries costs nothing extra (a call per file would be ~7× slower), and 8 threads are about 5× faster than today. A larger buffer alone changes nothing. Cold-cache times (first walk after boot) were not measured. On SSDs they should gain at least as much from parallel reads, and on rotating disks the 2-thread limit applies.

Not chosen: reading the MFT directly (`FSCTL_ENUM_USN_DATA` or the raw `$MFT`, as WizTree does) is faster still on a whole NTFS volume, but it needs administrator rights, works only on NTFS and only pays off for whole volumes.
- Output (pipeline use): one `PcFolderUsage` per direct child of `<folder>` (or down to `-Depth`): `Path`, `Name`, `IsFolder`, `Size` (on disk), `Length` (logical), `Files`, `Folders`, `Inaccessible`, `Percent` (of the parent). `-AsTree` returns the root node with `Children`. So `Get-PcFolderUsage C:\Users\me | Select -First 5` works in scripts and plugins.
- FileSystem only: other providers fail with "Disk usage works on file-system folders only".
- Stop: `StopProcessing` cancels the walk (`CancellationToken`).

### `usage` op (renderer op, background lane)

The panel does not type a command for a view switch (same as `list`); it uses one op, `usage {action, …}`, that shares the walker (`UsageWalks` in `FolderUsage.cs`). The tree stays in the bridge and the panel asks for one folder at a time, so nothing the size of the tree crosses the pipe:

- `start {path} → {walk, path}`: starts a walk on threads of its own (not the Lister pool, so listings are not blocked). At most 4 trees are kept; the panel closes its old one when it starts another.
- Events `{t:'usage', walk, done, running, stopped, size, length, files, folders, inaccessible, ms}` every 250 ms while anything of the walk runs, and once when it ends: the root's totals so far. Totals are added up the tree as each folder is read, so a folder's numbers climb while it is counted; `done` per node says everything below it has been read.
- `level {walk, path, files?} → {inside, ev, node, dirs, files}`: the folder's totals and its subfolders'. With `files`, its files are read again (one directory read) and its own share of the totals corrected, so files added, deleted or grown show at once. `inside: false`: the path is not in the tree.
- `sync {walk, path, names}`: after the panel listed a folder of the tree, subfolders not in `names` leave the tree (totals above corrected) and new ones are walked and added.
- `refresh {walk, path}`: Ctrl+R; the folder is walked again and swapped in when done (the root: a new walk).
- `stop {walk}`: Esc; what was found stays. `close {walk}`: the view closed; the tree is dropped.
- Memory: only folders are kept as nodes (files are summed into their folder; the shown folder's files are read again with `level`).

## Renderer

- `PanelView` gains `'usage'`; `store.setView` starts the walk for the panel's folder when it is on the file system, else flashes "Disk usage works on file-system folders only" and stays in its view. `rememberPaths` saves `usage` as `normal` (decision 5).
- State per panel: `Panel.usage` (`UsageState`: walk, root, last event, the shown level, the view's sort), `store/usage.ts` for the requests (one `level` at a time per panel, the next one coalesced), `lib/usage.ts` pure and unit-tested (level view, cells, sort, bars, percentages, progress text).
- The view is the list view with other columns (`Panel.tsx`, `usageColumns`): icon, name, a bar relative to the largest item (blue for folders, grey for files: cyan stays the focus colour; striped while a folder is still counting), percent of the shown folder, size on disk, files below. The tooltip has both sizes and the counts. Under the list, a line with the progress ("Counting… 1 234 567 files, 890 folders, 412 GB · 0:14", then the totals and time) and a Stop button while counting.
- Entries are sorted by `sortUsage` (`arrange` with the side): by size on disk, files and folders mixed, equal sizes by name; the Name and On disk headers sort (name ascending or size descending first). The panel's own sort is kept for the other views.
- Navigation inside the walked root reuses the tree; going above the root (or to another drive) starts a new walk there. History, `cd` and the other panel behave as in the list view.
- Operations: cursor, selection, F5/F6/F8, rename, Enter, the context menus, drag out and drops work as in the list view (the rows are the panel's entries). After every listing of the panel (navigation, the prompt's reload, the focus reload) `usageListed` sends `sync` with the listed folder names and asks for the level with its files: deleted, moved-away and new items show without Ctrl+R; a change inside an existing subfolder made elsewhere needs Ctrl+R (decision 6).
- Ctrl+R (`reread`) in the usage view: the active panel's folder is walked again (`refresh`).
- Esc (`clearFilter`) while counting stops the walk; the sizes found so far stay, "Stopped: …" under the list.
- Walks live in the session that started them: after switching session tabs the next `level` finds no walk and a new one starts.

## Plugin `resources/plugins/DiskUsage`

Script only, tracked source, on by default, ApiVersion 1.6:

- Key **Ctrl+Shift+F2** → `usageView` (toggles usage ↔ normal; next to the gallery's Ctrl+Shift+F1), FileSystem scope.
- Toolbar "Disk usage" (icon `usage`, a new `TOOLBAR_ICONS` entry, the default icon of `usageView`) after "Swap" (not after "Compare folders": that anchor is missing when DirSync is disabled).
- Palette command `diskusage-report` ("Disk usage report in the terminal"): types `Show-DiskUsage -LiteralPath $source`, a table of the largest items with text bars from `Get-PcFolderUsage`.
- No menu entry on folders: no plugin command can open a folder in a given view, and Enter then Ctrl+Shift+F2 does it.

The action id `usageView` is core (`store/actions.ts`, `ACTION_TITLES`, docs/plugins.md "UI action ids"); without the plugin it works through the panel header's button and the palette.

## Tests

- Unit: `lib/usage.test.ts` (root containment, cells by name, files kept between levels, sort, header clicks, bars and percentages, progress text, tooltip).
- Integration (`describe('disk usage (#33)')`): a temp tree with nested folders, a junction (not followed) and a sparse file (size on disk < length); `Get-PcFolderUsage` order, `-AsTree`, `-Depth`, a non-file-system path refused; Space's `dirSize` on the same walk; the `usage` op: a walk to its end, levels, a path outside the tree, `sync` after a folder was deleted and another created, `refresh` of a subfolder, stop, close, an unknown walk. The plugin passes `Test-PcPlugin` with the other shipped plugins. Not covered: an unreadable folder (needs changing ACLs) and a rotating disk's 2-thread limit.

## Out of scope

- Treemap graphics (bars only).
- Zips and content stores (decision 4).
- Persisting walks between runs.
