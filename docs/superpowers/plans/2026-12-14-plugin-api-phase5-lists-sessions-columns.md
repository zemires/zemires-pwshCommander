# Plugin API #22: list actions, New-PcSession, Register-PcColumn — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The three small bridges the tools need: a terminal tab that runs a plugin's command, keys scoped to one `Show-PcList` popup, and extra panel columns computed by plugins in the background lane.

**Architecture:** Each is a bridge cmdlet plus the app's side, like `Show-PcDialog` (#21). `New-PcSession` sends an event; the app opens a tab whose `PwshSession` types the command after its hello (echoed, in history). `Show-PcList -Actions` carries validated actions in the `list` event; the popup lays them over the keymap and lists them in a menu. `Register-PcColumn` keeps the column's scriptblock as text in a process-wide registry; `Lister.List` evaluates matching columns in the pool, after the items, within a budget.

**Tech Stack:** C# bridge (net8.0-windows, System.Management.Automation), TypeScript (Electron main, React renderer), vitest (unit + integration with real pwsh).

**Spec:** `docs/superpowers/specs/2026-12-13-plugin-tools-design.md` ("Lists, terminals, columns"; anti-goals; constraints). Issue #22 (`.issues/open/22-plugin-api-show-pclist-actions-new-pcsession-command-register-pccolumn.md`).

## Global Constraints

- Never touch the main runspace from a non-pipeline thread; listings run in the `Lister` pool; actions run typed in the main lane.
- Pool runspaces do not see the user's session state: column scriptblocks may only use the plugin's functions and `$Item`.
- No hidden work: a plugin's command is typed (echoed, in history), never run silently on its behalf.
- A listing must never block the prompt; a column "must stay cheap; bounded per listing".
- Plugin UI looks like the app (no foreign windows).
- Each bridge has a sample and an integration test (issue: "Done when").
- Pin exact dependency versions; quote PowerShell literals with `q()` / `Engine.Quote`; repo files are CRLF.
- Keep `docs/plugins.md`, the samples and the `documented sample plugin` tests in step; update CLAUDE.md (Plugins) and README's plugin line.

## Review Focus

1. A column `-Value` that throws or is slow on every item: the listing still comes back within the budget, with empty cells, the column's error and `columnsCut` (Task 3 test "keeps columns within their budget").
2. A plugin that is disabled or no longer registers its column: after the reload the column is gone from listings (Task 3 test "drops a column on reload").
3. A command with quotes and several statements given to `New-PcSession`: typed exactly as given (Task 1 test "types the start command after hello").
4. `-Actions` binding a chord the list already uses (Del) wins in that list; Esc and Ctrl+Enter, used by the popup itself, are refused (Task 2 tests "refuses bad actions" and unit "lays list actions over the keymap").
5. A folder outside a column's `-Provider`/`-Path`: no `columns` in its listing and no script run (Task 3 test "adds a column only in its scope").

---

### Task 1: `New-PcSession -Command [-Title] [-Path]`

**Files:**
- Create: `bridge/PwshCommander.Bridge/SessionCmdlet.cs`
- Modify: `src/shared/protocol.ts`, `src/main/session.ts`, `src/main/index.ts`, `src/main/ipcGuard.ts` (if the sessionNew parser lives there), `src/shared/ipc.ts`, `src/preload/index.ts`, `src/renderer/src/store/{types.ts,sessions.ts}`, `src/renderer/src/lib/sessions.ts`, `src/renderer/src/Terminal.tsx` (tab label)
- Create sample: `docs/plugin-sample/LogTail/{plugin.psd1,LogTail.ps1}`
- Docs: `docs/plugins.md` (cmdlet row, "Terminal tabs" section, LogTail sample), CLAUDE.md, README
- Test: `src/main/session.int.test.ts`, `src/renderer/src/lib/lib.test.ts`

**Interfaces:**
- Produces (protocol): `NewSessionEvent { t: 'newSession'; command: string; title: string; cwd: string }` in `BridgeEvent`.
- Produces (main): `SessionOptions.startCommand?: string` — after the verified hello, `PwshSession` sends `run {kind:'typed', script: startCommand}` once (reply ignored, errors swallowed). `IPC.sessionNew(cols, rows, cwd, command?)`; `createSession(cols, rows, cwd, command?)`. `command` is a string of at most 32 768 chars.
- Produces (renderer): `SessionInfo.title: string` ('' = none); `newSession(this: Store, opts?: { cwd?: string; command?: string; title?: string }): Promise<void>`; `lib/sessions.ts` `tabTitle(s: { title?: string; location: string }, home: string): string` (title when set, else `sessionLabel`).

- [ ] **Step 1: Write the failing tests**
  - int (top-level `PwshSession + bridge`): `it('New-PcSession sends the command, title and folder', …)`: `waitFor(s,'newSession')` then `run silent "New-PcSession -Command 'Get-Date' -Title 'Clock' -Path <root>"` → event `{ command: 'Get-Date', title: 'Clock', cwd: root }`; without `-Path` and `-Title`: `cwd` = the session's FileSystem location, `title` ''. `evaluate("try { New-PcSession -Command ' ' } catch { $_.Exception.Message }")` matches `/Command/`.
  - int: `it('types the start command after hello', …)`: a new `PwshSession` with `startCommand: "Set-Content -LiteralPath <q(out)> -Value 'it''s'; 'two' | Add-Content -LiteralPath <q(out)>"` → file holds `it's` and `two`; `(Get-History -Count 1).CommandLine` equals the command. Dispose it.
  - unit `describe('session tabs')`: `tabTitle({title:'Clock', location:'C:\\x'}, '')` = `'Clock'`; `tabTitle({title:'', location:'C:\\Users\\me'}, 'C:\\Users\\me')` = `'~'`.
- [ ] **Step 2: Run them; expected FAIL** (`New-PcSession` not recognized; no `startCommand`; `tabTitle` missing).
- [ ] **Step 3: Implement**
  - `NewSessionCmdlet` (`New-PcSession`): `[Parameter(Mandatory, Position=0)] string Command` (whitespace-only → terminating error "New-PcSession: -Command is empty."), `string Title = ""`, `string? Path`. cwd = `-Path` resolved with `GetUnresolvedProviderPathFromPSPath`, else `SessionState.Path.CurrentLocation` when its provider is FileSystem (`Paths.Plain` of `ProviderPath`), else ''. `Engine.Send(new { t = "newSession", command, title, cwd })`; returns nothing.
  - `PwshSession`: on the first verified hello, if `startCommand`, `void this.request('run', { kind: 'typed', script }).catch(() => undefined)`.
  - Renderer `sessions.ts` `case 'newSession'`: `this.newSession({ cwd: e.cwd, command: e.command, title: e.title })` (from any session; the new tab becomes active, as Ctrl+N). `newSession` keeps its Ctrl+N behaviour without `opts`.
  - Tabs use `tabTitle`; the window title stays the location.
  - Sample `LogTail`: `function Start-PcLogTail([string]$Path)` → `New-PcSession -Command "Get-Content -LiteralPath $([PwshCommander.Bridge.Engine]::Quote($Path)) -Wait -Tail 40" -Title "tail $(Split-Path -Leaf $Path)"`; `Add-PcMenuItem 'Follow in a new tab' { Start-PcLogTail $cur.FullName } -Extension log,txt -File`.
  - int `documented sample plugin`: `it('LogTail: follows a file in a new tab', …)` loads it (user dir), checks the menu entry `-Extension` `['log','txt']`, runs `Start-PcLogTail <q(file)>` silently → `newSession` event with `command` = `Get-Content -LiteralPath '<file>' -Wait -Tail 40`, `title` = `tail app.log`.
- [ ] **Step 4: Run the tests; expected PASS.** Then `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** `feat(plugins): New-PcSession opens a terminal tab running a command`.

### Task 2: `Show-PcList -Actions`

**Files:**
- Modify: `bridge/PwshCommander.Bridge/ShowListCmdlet.cs`, `src/shared/protocol.ts`, `src/renderer/src/store/{types.ts,sessions.ts,listPopup.ts}`, `src/renderer/src/ListPopup.tsx`
- Create: `src/renderer/src/lib/listActions.ts`
- Create sample: `docs/plugin-sample/Duplicates/{plugin.psd1,Duplicates.ps1}`
- Docs: `docs/plugins.md` (Show-PcList row, "List actions" section, Duplicates sample), CLAUDE.md (List popup), README
- Test: `src/main/session.int.test.ts`, `src/renderer/src/lib/lib.test.ts`

**Interfaces:**
- Produces (protocol): `ListAction { chord: string; title: string; script?: string; action?: string; drop: boolean }`; `ShowListEvent.actions?: ListAction[]` (omitted when none).
- Produces (renderer): `lib/listActions.ts` `listActionMap(actions: readonly ListAction[] | undefined): Map<string, ListAction>` (key: `normalizeChord(chord)`; invalid chords left out; a later one of the same chord wins). `ListPopup.actions: Map<string, ListAction>`. Store `listRunAction(this: Store, a: ListAction): void`; `listActionsMenu(this: Store, x: number, y: number): void`.

- [ ] **Step 1: Write the failing tests**
  - int: `it('Show-PcList sends its actions', …)`: `Show-PcList 'a','b' -Actions @{Key='Del';Title='Recycle';Command={ 'x' };Drop=$true}, @{Key='Ctrl+K';Title='Keep';Command='selectAll'}` → event `actions` = `[{ chord:'Del', title:'Recycle', script:" 'x' ", drop:true }, { chord:'Ctrl+K', title:'Keep', action:'selectAll', drop:false }]` (script is the scriptblock's text as `ToString()` gives it).
  - int: `it('refuses bad actions', …)` (each `try { Show-PcList 1 -Actions … ; 'none' } catch { $_.Exception.Message }`): no Key → `/Key/`; `Key='Ctrl+Nope'` → `/not a key/`; `Key='Esc'` and `Key='Ctrl+Enter'` → `/used by the list/`; no Title → `/Title/`; no Command → `/Command/`; two actions with `Del` → `/twice/`.
  - unit `describe('list actions')`: `listActionMap([{chord:'ctrl+k',…}, {chord:'Nope+X',…}, {chord:'Ctrl+K', title:'later',…}])` has one key `'Ctrl+K'` with title `'later'`; `listActionMap(undefined).size` = 0.
- [ ] **Step 2: Run them; expected FAIL.**
- [ ] **Step 3: Implement**
  - Cmdlet: `[Parameter] Hashtable[]? Actions`. Per action (case-insensitive keys): `Key` (string, chord regex as `Test-PcChord` in dsl.ps1, copied into C#), `Title` (non-empty), `Command` (ScriptBlock → `script` = `ToString()`; non-empty string → `action`), `Drop` (`LanguagePrimitives.IsTrue`). Errors are terminating, prefixed `Show-PcList: action N …`; Esc and Ctrl+Enter: "… '<key>' is used by the list". Chords compared case-insensitively for "twice".
  - Renderer: the `list` event stores `actions: listActionMap(e.actions)`. In `ListPopup` `onKeyDown`, after Esc and Ctrl+Enter, a chord in `l.actions` runs `store.listRunAction(a)` before the keymap.
  - `listRunAction`: `script` → `this.listRun(script, targets, a.drop)` with `targets = this.listTargets()` (so `$sel`/`$selPaths` are the list's items, as now); `action` → `this.listAction(action) || this.dispatch(action)`.
  - Menu: with actions, the `contextMenu` action (Shift+F10, ContextMenu key) and a plain right click on a row open `listActionsMenu`: one entry per action (label = title, hint = chord), then, when the list's provider is FileSystem, a separator and "Windows menu…" (the existing `listShellMenu`). Shift+right click and `shellMenu` (Ctrl+Shift+F10) stay the Windows menu. Without actions, nothing changes.
  - The footer hints show each action as `<chord> <title>` before the built-in hints.
  - Sample `Duplicates`: `function Find-PcDuplicates([string]$Path = $PWD.ProviderPath)` — files under `$Path` (recursive, `-File`), groups by `Length` (> 0, count > 1), then `Get-FileHash -Algorithm SHA256`, keeps files whose hash occurs more than once, adds `Hash` as a note, sorted by hash then name; `Show-PcList -Title "Duplicates in <leaf>" -Actions @{Key='Del';Title='Recycle';Command={ Remove-ItemToRecycleBin -LiteralPath $selPaths };Drop=$true}, @{Key='Ctrl+H';Title='Hashes in the terminal';Command={ Get-FileHash -LiteralPath $selPaths | Format-Table Hash, Path }}`. `Add-PcCommand duplicates { Find-PcDuplicates } -Title 'Find duplicates…'` scoped `-Provider FileSystem`.
  - int `documented sample plugin`: `it('Duplicates: lists duplicate files with its actions', …)`: folder with `a.txt`='x', `b.txt`='x', `c.txt`='y' → `Find-PcDuplicates <q(dir)>` → `list` event items `p` = `[a.txt, b.txt]` (full paths), actions chords `['Del','Ctrl+H']`, `drop` `[true,false]`.
- [ ] **Step 4: Run the tests; expected PASS.** `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** `feat(plugins): Show-PcList -Actions`.

### Task 3: `Register-PcColumn`

**Files:**
- Create: `bridge/PwshCommander.Bridge/Columns.cs`
- Modify: `bridge/PwshCommander.Bridge/Lister.cs` (`List`), `bridge/PwshCommander.Bridge/init.ps1` (`$__pcLoadKeys`: `[PwshCommander.Bridge.PcColumns]::Begin()` before keys.ps1, `::Commit()` after the plugins, also when loading failed), `src/shared/protocol.ts`, `src/renderer/src/lib/layout.ts`, `src/renderer/src/Panel.tsx`, `src/renderer/src/store/{types.ts,panels.ts}`, `src/renderer/src/app.css`
- Create sample: `docs/plugin-sample/GitStatus/{plugin.psd1,GitStatus.ps1}`
- Docs: `docs/plugins.md` (cmdlet row, "Columns" section, GitStatus sample; remove #22 from "Coming in later versions"), CLAUDE.md, README
- Test: `src/main/session.int.test.ts` (inside `describe('plugins')`, fixture plugin), `src/renderer/src/lib/lib.test.ts`

**Interfaces:**
- Produces (bridge): `Register-PcColumn -Name <string> -Provider <string[]> [-Path <string[]>] -Value <scriptblock> [-Width <int, chars, 1–60, default 10>] [-Align Left|Right]` (public `RegisterColumnCmdlet`); `public static class PcColumns { Begin(); Commit(); }` (internal: `Register(def)`, `For(string provider, string path) → IReadOnlyList<Def>`). The same `Name` (case-insensitive) replaces. Outside Begin/Commit a registration goes to the current set; inside, to the pending set that Commit makes current.
- Produces (protocol): `PluginColumn { name: string; width: number; align: 'left' | 'right'; error?: string }`; `Listing.columns?: PluginColumn[]`, `Listing.columnsCut?: boolean`, `Entry.c?: string[]` (one cell per listing column; set only when the listing has columns).
- Produces (renderer): `listMetrics(fontSize: number, showIcons: boolean, extra: readonly { width: number }[] = []): ListMetrics` (an extra track per column, `px(width * 0.6)`, after Ext); `Panel.columns: PluginColumn[]` (default `[]`, from the listing).
- Limits (constants in `Columns.cs`): at most 3 columns per listing (registration order), values for at most 2 000 items, 2 s per listing for all columns together; cells single-line, ≤ 200 chars.

- [ ] **Step 1: Write the failing tests**
  - int `describe('columns')` in `plugins`, fixture plugin `Col` registering `Register-PcColumn -Name Len2 -Provider FileSystem -Path '<root>\cols*' -Width 6 -Align Right -Value { param($Item) Get-PcColLen $Item }` (plugin function: `"$($Item.Name.Length * 2)"`), `Bad` (`-Value { throw 'colfail' }`, same scope), `Slow` (`-Path '<root>\slow*'`, `Start-Sleep -Milliseconds 50; 'z'`):
    - `it('adds a column only in its scope', …)`: list `<root>\cols` (files `ab.txt`, `c.txt`) → `columns` = `[{name:'Len2',width:6,align:'right'}, {name:'Bad',width:10,align:'left',error:/colfail/}]`, `ab.txt` `c` = `['12','']`; list `<root>` → no `columns`, no `c`.
    - `it('keeps columns within their budget', …)`: `<root>\slow` with 80 files → listing in < 6 s, `columnsCut` true, some cells `'z'`, the rest `''`.
    - `it('drops a column on reload', …)`: remove the fixture, reload → `<root>\cols` has no `columns`.
  - unit `describe('panel columns')`: `listMetrics(10, false, [{width:4}]).columns` = `'minmax(0, 1fr) 43px 24px 56px 102px 28px'`; with no extra it equals today's value.
- [ ] **Step 2: Run them; expected FAIL.**
- [ ] **Step 3: Implement**
  - Matching (`For`): provider names case-insensitive; with `-Path`, a `WildcardPattern` (IgnoreCase) must match the listing's folder or a folder above it (as `lib/scope.ts` `scopeMatches`); `[`/`]` literal (escape them before building the pattern, as the docs say for keys).
  - `Lister.List`: when `For(provider, path)` is non-empty and there are items, run one more pool script with `($items, $defs, budgetMs, maxItems)` that creates each column's scriptblock from its text, evaluates `& $sb $item` per item and column under one stopwatch, turns each result into a single-line string, catches per cell (first message per column kept), stops at the budget or item cap, and returns `{ cells, cut, errors }`. Archives and format-view-only listings are unchanged; the normal entries get `c`.
  - `$__pcLoadKeys` wraps keys and plugins in Begin/Commit (Commit in a `finally`).
  - Panel: normal view with `p.columns.length` → `--cols` from `listMetrics(fontSize, showIcons, p.columns)`; headers after Ext (not sortable; `title` = the error, or "Not computed for every item (too slow)" when `columnsCut`); cells `e.c?.[i] ?? ''` with `a-<align>`. Format view unchanged.
  - Sample `GitStatus`: `Register-PcColumn -Name Git -Provider FileSystem -Width 3 -Value { param($Item) Get-PcGitState $Item }`; `Get-PcGitState` caches per folder for 2 s in `$script:` state (`git -C <dir> rev-parse --show-toplevel`, then `git -C <root> status --porcelain=v1 -z --untracked-files=normal`); a file shows its code (`M`, `A`, `D`, `R`, `?`), a folder `M` or `?` when something under it is; outside a repo '' with one cached lookup; `git` missing → ''.
  - int `documented sample plugin`: `it('GitStatus: shows each file's git state', …)` (skipped when `git` is not on PATH): temp repo, `clean.txt` committed, `mod.txt` committed then changed, `new.txt` untracked, `sub\x.txt` untracked → listing cells for Git: `clean.txt` '', `mod.txt` 'M', `new.txt` '?', `sub` '?'.
- [ ] **Step 4: Run the tests; expected PASS.** Then full suite: `pnpm typecheck`, `pnpm lint`, unit, integration.
- [ ] **Step 5: Commit** `feat(plugins): Register-PcColumn`.
