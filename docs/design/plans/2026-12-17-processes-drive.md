# Processes drive (`Proc:`) Implementation Plan

> **For agentic workers:** steps use checkbox (`- [ ]`) syntax for tracking. Work task by task; each task ends green
> (`pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm test:int` where the bridge or a plugin changed).

**Issue:** #24, Tool (P1): Processes drive `Proc:`. It depends on #19 (script drives) and #20 (scoped keys), and both are merged.

**Spec:** `docs/design/specs/2026-12-13-plugin-tools-design.md` (tools table, first row; "Calls made during review": native
code goes into the bridge as general public cmdlets; the admin helper loads plugins).

**Goal:** a shipped, script-only plugin `Processes` with these parts:
- A `Proc:` drive that shows the processes as a tree by parent. The columns are CPU, memory, PID, user and path, and the drive re-lists every 2 s.
- These actions: kill (F8), kill a process tree, change priority, open file location (in the other panel) and properties.
- "Retry as administrator" through `Invoke-PcAdmin` when Windows denies an action.

The plugin uses only the public plugin API. The native work goes into two new public bridge cmdlets (API 1.3).

**Architecture:**
1. **Bridge (API 1.3):**
   - `Get-PcProcess` takes one fast native snapshot of all processes (Toolhelp32, plus one `OpenProcess` each). The snapshot is shared by every runspace in the pwsh process, so CPU % is a delta between snapshots.
   - `Show-PcProperties` opens the Windows Properties sheet for files. It reuses `ShellMenu.cs`.
   - `Engine.IsDenied` also recognizes `Win32Exception` 5 (access denied). With that, `Stop-Process` and `PriorityClass` failures offer "Retry as administrator".
   - `Lister.Map` shows a `Length` on a container, so a parent process shows its memory too.
2. **Plugin** `resources/plugins/Processes`:
   - `Register-PcDrive Proc` lists the tree from `Get-PcProcess`. It always resolves a path by the PID in its last segment.
   - It registers 3 columns (CPU %, User, Path), ships a format view, and adds scoped keys, menu entries, a hotlist entry and dialogs (kill, priority).
3. **Renderer:** only a new toolbar icon, `process`. Everything else is existing API.

---

## Decisions (correct if wrong)

- **Item names:** `<name> (<pid>)`, for example `explorer (1234)`. The name is the image name without `.exe`. Names must be unique within a folder, and a PID alone is unreadable. The cursor and selection survive a refresh, because the reload keeps them by name.
- **Path resolution by the last segment's PID:** `Proc:\explorer (1234)\cmd (5678)` lists the children of 5678, whoever its parent is now. When a parent exits, Windows does not re-parent its children. The tree shows such orphans at the root, but a panel that is already inside one keeps working.
  - The segment's name must still match. This guards against PID reuse.
  - A process that exited lists as an empty folder. Its `-Item` returns nothing, so `Get-Item` says "not found".
- **Tree roots:** a process whose parent PID is not alive, or whose parent started *after* it (PID reuse), is a root. Idle (0) and System (4) are roots.
- **Containers:** a process with at least one live child is a container. A leaf turns into a container when it starts a child, and its path stays valid.
- **Columns:**
  - Normal view: Name (with the PID), Size = working set (`Length`, sortable), Date = start time (`LastWriteTime`, sortable).
  - Plugin columns (at most 3): CPU % (right, 6), User (14), Path (40).
  - Format view (`Processes.format.ps1xml`): Name, PID, CPU %, Memory, Private, Threads, User, Started, Path.
  - Plugin columns cannot sort. Sorting by CPU is a follow-up (sortable plugin columns), not part of this issue.
- **F8 kills only the selected processes**, like Task Manager's "End task". The children keep running and show up as roots.
  - A "Kill process tree" checkbox in the kill dialog, the `proc-kill-tree` command and `Stop-ProcessTree` kill the children first, depth first.
  - `-Remove` (that is, `Remove-Item Proc:\…`) kills only the process itself. docs/plugins.md normally says `-Remove` deletes "anything in it", and the Processes section documents this exception.
- **Confirmation:** a scoped F8 runs `proc-kill`, a `Show-PcDialog` titled "Kill N processes" with a preview table, the Tree checkbox and the OK label "Kill". On OK it types:
  - `Stop-Process -Id 1234, 5678 -Force`, or
  - `Stop-ProcessTree -Id …` (a plugin function).

  The command is visible and goes into history. Access denied → the typed reply carries `denied` → "Retry as administrator" → `Invoke-PcAdmin { Stop-Process … }`. The admin helper loads plugins, so `Stop-ProcessTree` works elevated too.
- **Priority:** `proc-priority` (menu entry "Priority…"):
  - It opens `Show-PcDialog` with a Choice field (Idle, BelowNormal, Normal, AboveNormal, High, RealTime), defaulting to the cursor process's priority. The RealTime label warns about the risk.
  - On OK it types `Get-Process -Id 1234 | ForEach-Object { $_.PriorityClass = 'High' }`.
  - A denial arrives as `SetValueInvocationException` → `Win32Exception(5)`, which the new `IsDenied` rule catches.
- **Open file location:** `proc-location` (menu "Open file location") types `Show-ProcessFile $selPaths`. This plugin function calls `Select-PcItem -Other <exe path>`, whose `dir` makes the other panel go to the folder and select the file. With several folders, the cursor item's folder wins.
- **Properties:**
  - Alt+Enter (scoped) runs `proc-properties`, which types `Show-PcProperties -LiteralPath <exe paths>`. These are the Windows file properties: signature and version.
  - F3 shows the process's own details through the format's list view (the item's Format-List): command line, parent, threads, private bytes, session, priority and start time.
- **CPU %** = Δ(kernel+user time) / (Δwall × logical processors) × 100 since the previous snapshot. The first snapshot shows 0 (empty). Snapshots younger than 500 ms are reused, so one refresh (listing plus columns) costs one snapshot.
- **What a non-elevated user sees:** the User, Path and command line of protected or other users' processes stay empty (the name and PID always show). Elevation is for actions, not listing.
- **API version:** the new cmdlets are API **1.3** ("Added in API 1.3" in docs). The plugin's manifest says `ApiVersion = '1.3'`, and only the major version is checked at load. Do not set `MinAppVersion` (dev builds skip it anyway).

## Review focus

1. **PID reuse:** a parent exits, and a new process takes its PID. Expected: the old children show as roots, not under the newcomer (the start-time check). → Task 1 unit check of `BuildTree` / an integration test with a fake snapshot.
2. **A panel inside a process that exits during the 2 s refresh:** expected an empty folder (no error flash every 2 s, no jump). → Task 3 integration test.
3. **Killing as a normal user a process owned by SYSTEM:** expected `denied` on the reply and the "Retry as administrator" offer. CI runners are elevated, so the test throws `Win32Exception(5)` itself. → Task 2.
4. **Refresh cost:** about 400 processes, every 2 s, in both panels. Expected: under 50 ms bridge time per listing, and the prompt never blocks (pool lane). → Task 1 timing assertion (loose: < 500 ms in CI).
5. **Names with characters PowerShell treats specially** (`[`, `]`, `*` in an image name, though rare): expected to work through `-LiteralPath`, the same as Bookmarks.

---

## File structure

Bridge (`bridge/PwshCommander.Bridge/`):
- `Processes.cs` (new): `PcProcess` (public record class), `ProcessSnapshot` (static, cached, thread-safe), `GetPcProcessCmdlet`.
- `ShellMenu.cs`: a public `ShowPropertiesCmdlet` (`Show-PcProperties`) next to the existing properties verb path.
- `Engine.cs`: `IsDenied` + `Win32Exception { NativeErrorCode: 5 }`.
- `Lister.cs`: `Map` keeps `Length` for containers that carry one.
- `Native.cs`: the P/Invokes (Toolhelp32, `OpenProcess`, `GetProcessTimes`, `GetProcessMemoryInfo`/`PROCESS_MEMORY_COUNTERS_EX`, `QueryFullProcessImageNameW`, `OpenProcessToken`/`GetTokenInformation(TokenUser)`/`LookupAccountSid`, `NtQueryInformationProcess(ProcessCommandLineInformation)`, `GetPriorityClass`, `ProcessIdToSessionId`).

Plugin (`resources/plugins/Processes/`, source, script only):
- `plugin.psd1`, `Processes.ps1`, `Processes.format.ps1xml`.

Renderer: `src/renderer/src/lib/toolbar.ts` (`process` icon), `resources/keys.ps1` header icon list (kept in step by the existing unit test).

Docs: `docs/plugins.md` (API reference lines, "Added in API 1.3", "Shipped: Processes", the note on a folder's `Length`), `resources/plugins/README.md`, `CLAUDE.md` (Plugins section).

Tests: `tests/session.int.test.ts` (`describe('processes')`). The existing `Test-PcPlugin` sweep of `resources/plugins` covers the plugin's loading.

---

## Task 1: `Get-PcProcess` (bridge)

- [ ] `PcProcess` with these properties: `Id`, `ParentId` (0 when it is a root by the rules above, the raw value in `ParentProcessId`), `Name` (without `.exe`), `ImageName`, `Path`, `User` (`DOMAIN\name`), `SessionId`, `Cpu` (double %, `null` on the first sample), `CpuTime` (TimeSpan), `WorkingSet`, `PrivateBytes`, `Threads`, `Priority` (`ProcessPriorityClass?`), `StartTime` (DateTime local), and `CommandLine` (filled only with `-Detail`).
- [ ] `ProcessSnapshot.Take()`:
  - Toolhelp32 for the PID, parent and thread count. Then one `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` per PID for times, memory, path, token and priority. A failure leaves those fields empty and never throws.
  - The user is cached by (pid, start time), and the account name by SID.
  - The snapshot is a static cache under a lock: a snapshot younger than 500 ms is returned as is. The previous CPU times are kept by (pid, start time) for the delta.
- [ ] `ProcessSnapshot.BuildTree` (internal, pure): this computes the root rule (parent alive and started before the child, not itself) and the children map.
- [ ] `Get-PcProcess [[-Id] <int[]>] [-Name <wildcard[]>] [-ChildOf <int>] [-Detail]`:
  - It writes `PcProcess` objects.
  - `-ChildOf 0` gives the roots, and `-ChildOf n` the children of n.
  - `-Detail` adds `CommandLine` (`NtQueryInformationProcess` class 60, Windows 8.1+).
  - It runs anywhere: main session, pool and admin helper. It is exported with the module, so the Lister pool's `InitialSessionState` has it like the other bridge cmdlets. Check `AgentOps.Cmdlets`: it is fine for it to show there too.
- [ ] Integration tests:
  - `Get-PcProcess -Id $PID` has `ParentId` = the app's pid, its `Path` ends with `pwsh.exe`, and `User`, `WorkingSet` > 0 and `StartTime` are set.
  - A child started with `Start-Process pwsh -ArgumentList '-NoProfile','-Command','Start-Sleep 120' -PassThru` is in `Get-PcProcess -ChildOf $PID`.
  - Two calls 600 ms apart give a `Cpu` between 0 and 100 on the second.
  - The whole snapshot takes < 500 ms.
- [ ] docs/plugins.md: the API reference line plus a short subsection under Cmdlets ("Added in API 1.3").

## Task 2: "denied" for Win32 access denied; `Show-PcProperties`; `Length` on folders

- [ ] `Engine.IsDenied`: while walking the exception chain, also return true for `System.ComponentModel.Win32Exception { NativeErrorCode: 5 }`. Integration test: a typed `Write-Error -Exception ([ComponentModel.Win32Exception]::new(5))` reply has `denied: true`, and one with code 2 does not.
- [ ] `Show-PcProperties [-LiteralPath] <string[]>`:
  - It opens the Properties sheet for file-system paths through the same code as the `properties` verb (`ShellMenu.cs`, its STA thread and hidden owner).
  - It returns at once. A non-file-system path is an error.
  - Check first whether the verb path needs the app's HWND. If it does, use the hidden owner window alone.
  - Integration test: a missing path or a `Proc:` path is an error. The sheet itself is not tested (it is UI).
- [ ] `Lister.Map`: when a non-file-system item is a container *and* carries a numeric `Length`, show it as the size, instead of `<DIR>` (-1). Integration test with a `Register-PcDrive` test drive whose folder item has `Length = 42`. Also check that the renderer's Size column and the status totals take a folder size from a listing, the way they take a `dirSize` result. Document this in the drive item contract in docs/plugins.md.

## Task 3: the plugin: drive and listing

- [ ] `plugin.psd1`: `Name = 'Processes'`, `Version = '1.0.0'`, `ApiVersion = '1.3'`, `EntryScript = 'Processes.ps1'`, Description, `Author = 'zemires'`.
- [ ] `Processes.ps1`:
  - Helpers:
    - `ConvertTo-ProcessItem($p, $hasChildren)`: `PSTypeName = 'Processes.Item'`, `Name = "$($p.Name) ($($p.Id))"`, `IsContainer`, `Length = WorkingSet`, `LastWriteTime = StartTime`, the `PcProcess` fields copied over, plus `Pid`.
    - `Get-ProcessIdFromPath($Path)`: the last segment's `\((\d+)\)$`. A malformed segment throws "not a process path".
  - Registration: `Register-PcDrive Proc -Description 'Processes' -Icon process -Refresh 2s -List { … } -Item { … } -Remove { … }`.
    - `-List ''` → the roots. Otherwise → the children of the last segment's PID, after checking that the name still matches; a dead or changed PID gives an empty list.
    - `-Item` → `Get-PcProcess -Id <pid> -Detail`, which feeds F3 and `Get-Item`.
    - `-Remove` → `Stop-Process -Id <pid> -Force -ErrorAction Stop`. The error's exception goes on as it is (so `Win32Exception` 5 → denied).
    - No `-Rename`, `-NewItem` or `-Copy`: the app flashes "cannot …".
- [ ] `Processes.format.ps1xml`: a table view and a list view for `Processes.Item`. It is loaded with `Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Processes.format.ps1xml')`. Check that loading it again (a plugin reload) does not add duplicate views. Use `-PrependPath` only if it is idempotent; otherwise guard with a `$script:` flag per runspace.
- [ ] `Register-PcColumn` × 3, `-Provider PcScript -Path 'Proc:\'`:
  - `CPU %`: `'{0:0.0}' -f $Item.Cpu`, empty when it is null or 0.
  - `User`.
  - `Path`.
- [ ] `Add-PcHotlistItem 'Processes' 'Proc:\' -Icon process`.
- [ ] Integration tests (`describe('processes')`):
  - `gci Proc:\` holds `System (4)`.
  - A started child pwsh shows under its parent's path: `gci "Proc:\…\pwsh ($PID)"` holds `pwsh (<child>)`.
  - `Get-Item` on that path has `Path` and `CommandLine`.
  - The listing op on `Proc:\` returns `pcDrive.refresh = 2000`, 3 columns, and entries with sizes.
  - Listing the folder of a process that has exited gives an empty listing, not an error.
  - `Remove-Item` on the child kills it (`HasExited`).

## Task 4: the plugin: actions, keys, menu

- [ ] Plugin functions (public, no `-Pc` in the name, so the API-reference test does not count them):
  - `Stop-ProcessTree -Id <int[]> [-Force]`: walks `Get-PcProcess -ChildOf` depth first, kills the children first, writes errors and does not stop at the first one.
  - `Show-ProcessFile [-LiteralPath] <string[]>`: resolves `Proc:` paths to `Path`, then `Select-PcItem -Other`.
- [ ] Commands:
  - `proc-kill` ("Kill process…"): `Show-PcDialog`. The title is "Kill N processes". The `-Items` field takes the selection's PIDs. There is one Bool field, `Tree` ("Also kill child processes", accelerator `&t`). The preview is a table of name, PID, user and path. The OK label is "Kill". The `-Command` returns the `Stop-Process`/`Stop-ProcessTree` line, with PIDs as numbers (no quoting needed).
  - `proc-kill-tree` ("Kill process tree"): the same dialog with Tree checked.
  - `proc-priority` ("Priority…"): `Show-PcDialog` with a Choice field. The default is the cursor process's `Priority`. It returns the `Get-Process -Id … | ForEach-Object { $_.PriorityClass = '<v>' }` line.
  - `proc-location` ("Open file location"): types `Show-ProcessFile $selPaths`.
  - `proc-properties` ("File properties"): types `Show-PcProperties -LiteralPath ((Get-Item -LiteralPath $selPaths).Path)` (or a plugin helper that skips an empty Path with a warning).
- [ ] Scoped keys (`-Provider PcScript -Path 'Proc:\'`):
  - `Set-PcKey F8 proc-kill -Title 'Kill'`.
  - `Set-PcKey Shift+F8 proc-kill-tree -Title 'Kill tree'`.
  - `Set-PcKey Del proc-kill`, `Set-PcKey Shift+Del proc-kill-tree`.
  - `Set-PcKey Alt+Enter proc-properties`.
  - F4 stays blocked: it flashes as for any plugin drive.
  - Check that the F-key bar shows "Kill" in `Proc:`.
- [ ] Scoped menu entries (`-Path 'Proc:\'`): "Kill…", "Kill process tree…", "Priority…", a separator, "Open file location", "File properties". They go before the default entries (`-Before` the first default entry that `Test-PcPlugin` shows is there).
- [ ] Integration tests:
  - `Test-PcPlugin resources/plugins/Processes` is `ok` and lists the keys, commands, menu items, drive, 3 columns and the hotlist item. The existing sweep covers loading; this assertion covers the content.
  - Dialog flow through the ops already used by the Renamer sample tests: `dialogPreview` lists the child, and `dialogOk` with `Tree = $false` types `Stop-Process -Id <child> -Force`, after which the child has exited.
  - With `Tree = $true` on a pwsh that started its own child, both have exited.
  - Priority: `dialogOk` with `BelowNormal` → `(Get-Process -Id <child>).PriorityClass` is `BelowNormal`.
  - `Show-ProcessFile` on the child → the `select` event with `side` = the other panel, `dir` = pwsh's folder and `names` = `pwsh.exe`.

## Task 5: icon, docs, CLAUDE.md

- [ ] `TOOLBAR_ICONS.process` (a stroked 24×24 path in the set's style, for example an activity/pulse line in a square) and its name in the default keys.ps1 header list. The existing unit test keeps them in step.
- [ ] docs/plugins.md:
  - The `Get-PcProcess` and `Show-PcProperties` reference lines ("Added in API 1.3").
  - Under Drives: "`Length` on a folder shows as its size".
  - "Shipped: Processes" (what it shows, the keys, that F8 kills without the children, elevation, that the columns cannot sort).
  - "Run as administrator": a Win32 access denied counts.
- [ ] `resources/plugins/README.md`: one paragraph on Processes.
- [ ] CLAUDE.md:
  - Plugins: a `Processes` bullet, like the Azure and ShellExtensions ones.
  - Run as administrator: the `Win32Exception` 5 rule.
  - Architecture/Bridge: `Processes.cs`.
- [ ] Manual check in the dev app (`pnpm dev`, `APPDATA` pointed at a scratch folder):
  - Alt+F1 → Processes; Enter into `explorer (…)`.
  - Refresh keeps the cursor, and the Size sort follows memory.
  - Format view; F3 details; F8 on a notepad → dialog → killed.
  - F8 on a service process → denied → "Retry as administrator" → UAC → killed.
  - Priority; Open file location; Alt+Enter.

---

## Out of scope / follow-ups

- Sortable plugin columns (sorting by CPU), a general renderer feature.
- A flat "all processes" view in the panel (the terminal has `Get-PcProcess` and `gci Proc:\ -Recurse`).
- Showing services hosted by svchost (that is the `Svc:` tool, its own issue), modules or handles per process, suspend or resume.
- `Ports:` (P3) can reuse `Get-PcProcess` for the owning process.
