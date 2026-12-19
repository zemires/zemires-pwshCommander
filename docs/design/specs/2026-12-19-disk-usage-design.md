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

The panel does not type a command for a view switch (same as `list`); it uses an op that shares the walker:

- `usageStart {path} → {walk}`: starts a walk on its own thread (not the Lister pool, so listings are not blocked) and returns its id. One walk per panel; starting another for the same panel cancels the old.
- Events `{t:'usage', walk, nodes, done, files, bytes, elapsedMs}` every ~250 ms: the folder nodes finished since the last event (path relative to the root, size, logical, files, folders, inaccessible) plus totals so far. Folder nodes are sent once complete, so the renderer never shows a partial size as final; the folder being walked shows as "counting".
- `usageStop {walk}`.
- Memory: only folders are kept as nodes (files are summed into their folder; the shown folder's files are listed by the normal `list`), so a drive of 2 M files and 300 k folders stays in the tens of MB in the renderer.

## Renderer

- `PanelView` gains `'usage'`; `store.setView` starts the walk (`usageStart`) for the panel's folder when it is on the file system, else flashes "Disk usage works on file-system folders only" and stays in its view. `parseLastPaths` maps a saved `usage` to `normal` (decision 5).
- State per panel: `usage: { root, walk, nodes: Map<rel, UsageNode>, done, totals }` (`lib/usage.ts`, pure, unit-tested: insert, lookup, adjust, sort, percentages).
- Navigation inside the walked root reuses the tree: the rows are the folder's subfolders (from the tree) and its files (from the normal listing, with their size on disk taken from the walk's per-file info for that level, sent with the node), sorted by size descending, `..` first. Going above the root (or to another drive) starts a new walk there. History, `cd` and the other panel behave as in the list view.
- Row (`UsagePanel.tsx`, fixed-height rows like `Panel.tsx`): icon, name, a bar proportional to the largest sibling (cyan for folders, the muted text colour for files; a hatched bar while a folder is still counting), percent of the shown folder, size on disk (`shortSize`), files count for folders. Tooltip: logical size, size on disk, files, folders, inaccessible folders. Header: the shown folder's total, progress ("Counting… 1.2 M files, 412 GB, 0:14") until done, and the drive's free space as now.
- Sorting: by size by default; the column headers (name, size, percent) sort as `nextSort` does, folders not forced above files.
- Operations: cursor, selection, F5/F6/F8, rename, Enter, the context menus, drag out and drops work as in the list view (the rows are the same `Entry` names). After a successful operation from the app, `adjustUsage` subtracts the deleted/moved-out items' sizes from their folder and its ancestors, and for copies/moves into a walked folder walks only the new items (a `usageStart` on them, merged). `reloadOnFocus` and the prompt's reload refresh the file rows but do not walk again (decision 6).
- Ctrl+R in the usage view: walks the shown folder again and replaces that subtree (parents adjusted by the difference).
- Esc while counting stops the walk (`usageStop`); the sizes found so far stay, marked "stopped" in the header.

## Plugin `resources/plugins/DiskUsage`

Script only, tracked source, on by default, ApiVersion 1.6:

- Key **Ctrl+Shift+F2** → `usageView` (toggles usage ↔ normal; next to the gallery's Ctrl+Shift+F1), FileSystem scope.
- Toolbar "Disk usage" (icon `usage`, a new `TOOLBAR_ICONS` entry) after "Compare folders".
- Menu "Disk usage" on folders (opens the panel in that folder in the usage view).
- Palette command `diskusage-report`: types `Get-PcFolderUsage $source | Sort-Object Size -Descending | Format-Table Name, @{n='Size';e={…}}, Percent` for a text report in the terminal.

The action id `usageView` is core (`store/actions.ts`, `ACTION_TITLES`, docs/plugins.md "UI action ids"); `usageView` without the plugin works through the panel header's button and the palette.

## Tests

- Unit: `lib/usage.test.ts` (tree insert, partial nodes, adjust after delete/move, sort and percentages, root change).
- Integration (`describe('disk usage')`): a temp tree with nested folders, a junction (not followed), an unreadable folder (counted as inaccessible), a sparse file (size on disk < length); the parallel walk gives the same totals as one thread and as `Get-ChildItem -Recurse -Force`; `Get-PcFolderUsage` output and `-AsTree`; the `usage` op's events, stop, and a second start cancelling the first; the plugin through `Test-PcPlugin`.

## Out of scope

- Treemap graphics (bars only).
- Zips and content stores (decision 4).
- Persisting walks between runs.
