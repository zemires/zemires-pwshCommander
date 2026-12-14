# Plugin API #23: v1 freeze, Test-PcPlugin — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Declare ApiVersion 1: a public surface that tests keep equal to the docs, private helpers out of it, `Test-PcPlugin` to check a plugin before shipping it, and every shipped and sample plugin checked by the integration tests.

**Architecture:** The public surface is every `Verb-Pc…` command (bridge cmdlets, DSL and init.ps1 functions) plus `Remove-ItemToRecycleBin` and the UI action ids; private helpers move to `__pc` names. An integration test compares the session's `*-Pc*` commands with those named in `docs/plugins.md`'s API reference, and the action ids there with `ACTION_TITLES`. `Test-PcPlugin` (C#) opens a runspace of its own like a listing runspace, inspects the folder as discovery does, loads it with the same loader and reports problems and what it added.

**Tech Stack:** C# bridge, PowerShell (dsl.ps1, plugins.ps1, init.ps1, pool.ps1), vitest integration tests.

**Spec:** `docs/superpowers/specs/2026-12-13-plugin-tools-design.md` ("Documentation and testing", "Calls made during review": ApiVersion 1). Issue #23 (`.issues/open/23-plugin-api-v1-freeze-docs-sample-plugin-test-pcplugin.md`).

## Global Constraints

- v1 covers the new cmdlets and the existing public surface (`Set-PcKey`, `Add-PcMenuItem`, `Add-PcCommand`, `Show-PcList`, `Select-PcItem`, `Invoke-PcAdmin`, `Start-PcJob`, `Set-PcClipboard`, the archive cmdlets, `Find-PcItem`, the selection variables, the documented action ids). Renames happen before the freeze; `__pc*` stays private.
- `Test-PcPlugin` loads the plugin in a clean runspace (never the user's session, never the listing pool) and reports problems.
- Integration tests load every shipped plugin.
- Never touch the main runspace from a non-pipeline thread. Repo files are CRLF. Quote PowerShell literals with `q()` / `Engine.Quote`.

## Review Focus

1. A plugin whose top level calls `New-PcSession`, `Show-PcList` or `Show-PcDialog`: `Test-PcPlugin` reports it and sends nothing to the app (Task 2 test "reports events sent while loading").
2. A plugin with a Mark of the Web, a bad manifest or a newer `MinAppVersion`: the same message as the app's discovery, status `skipped`, and nothing runs (Task 2 test "reports a plugin the app would skip").
3. `Test-PcPlugin` on a plugin that registers drives and columns: nothing changes in the app (no drive in the main session, no column in listings) (Task 2 test "leaves the app as it was").
4. A user's keys.ps1 that called a renamed private helper: it was documented as private; the rename shows as an unknown command error with its line, the rest loads (no test; ruling).
5. A command added to the bridge later without docs: the freeze test fails, naming it (Task 1 test "documents every public command").

---

### Task 1: The v1 surface

**Files:**
- Modify: `bridge/PwshCommander.Bridge/{dsl.ps1,plugins.ps1,init.ps1,pool.ps1,Plugins.cs,ScriptDrives.cs,ShowListCmdlet.cs}` (renames), `docs/plugins.md`, `CLAUDE.md`
- Test: `src/main/session.int.test.ts` (`describe('keys.ps1')` or the main describe: it needs the main session)

**Interfaces:**
- Produces: renames — `Reset-PcKeys` → `__pcResetKeys`, `ConvertTo-PcBinding` → `__pcBinding`, `ConvertTo-PcScope` → `__pcScope`, `Get-PcScopeKey` → `__pcScopeKey`, `Test-PcChord` → `__pcTestChord`, `Find-PcIndex` → `__pcFindIndex`, `Add-PcListEntry` → `__pcAddListEntry`, `Find-PcUnsafeStatement` → `__pcFindUnsafeStatement`, `Import-PcPlugins` → `__pcImportPlugins`, `Import-PcPluginList` → `__pcImportPluginList`, `Publish-PcKeys` → `__pcPublishKeys`, `Publish-PcColors` → `__pcPublishColors`.
- Produces (docs): `docs/plugins.md` "API reference (ApiVersion 1)" names every public command in code spans; "What is private" says: every name starting with `__pc`.

- [ ] **Step 1: Write the failing tests**
  - int `it('documents every public command', …)`: in the main session, `Get-Command -Name '*-Pc*' -CommandType Function, Cmdlet` whose `Source` is the bridge module or whose `ScriptBlock.File` is under `bridgeDir`, plus `Remove-ItemToRecycleBin` → set A; every `` `Verb-PcNoun` `` (regex `` `([A-Z][a-z]+-Pc[A-Za-z]+) ``) inside `docs/plugins.md` between `## API reference` and `### What is private` → set B; `expect([...A].sort()).toEqual([...B].sort())`.
  - int `it('documents every UI action id', …)`: the words of the code block under `#### UI action ids` equal `Object.keys(ACTION_TITLES)` sorted (import from `../renderer/src/store/actions` only if it loads without a DOM; else from where `ACTION_TITLES` can be imported in node).
- [ ] **Step 2: Run them; expected FAIL** listing the private helpers (A has them, B does not) and any action id missing from the docs.
- [ ] **Step 3: Implement** the renames everywhere (bridge sources, C# strings that call them, docs, CLAUDE.md); fix the docs' lists until both tests pass. Private helpers keep `function global:` where they are global today.
- [ ] **Step 4: Run** `pnpm bridge`, the two tests, then `-t "keys.ps1|plugins|scoped keys|loader scope|plugin drives|dialogs|documented sample plugin"`; expected PASS.
- [ ] **Step 5: Commit** `refactor(plugins): v1 surface, private helpers under __pc`.

### Task 2: `Test-PcPlugin`

**Files:**
- Create: `bridge/PwshCommander.Bridge/TestPluginCmdlet.cs`
- Modify: `bridge/PwshCommander.Bridge/Plugins.cs` (`Inspect`), `Lister.cs` (session state factory shared with the test runspace), `Engine.cs` (`Send` in a test runspace), `Columns.cs` (record in a test runspace), `docs/plugins.md`, `CLAUDE.md`
- Test: `src/main/session.int.test.ts` (`describe('plugins')`)

**Interfaces:**
- Produces: `Test-PcPlugin [-Path] <folder>` → one `PwshCommander.Bridge.PluginTestResult { Name, Version, Path, Status ('ok' | 'skipped'), Problems: string[], Keys, Commands, MenuItems, ToolbarItems, Drives, Columns: string[] }`; each problem is also written as a warning. `Plugins.Inspect(string dir, string source, string? appVersion): PluginInfo` (one folder's manifest checks, the same as `Discover` uses).
- Test runspace: `Lister.NewSessionState()` (the pool's `InitialSessionState` without `pool.ps1`); in it `$__pcTest = $true`, `dsl.ps1`, `plugins.ps1`, `__pcResetKeys`, `__pcImportPlugins @($info)`. `Engine.Send` from a runspace registered as testing records `"<event> sent to the app while loading: call it from a function"` instead of sending. `Register-PcColumn` there records the name only.

- [ ] **Step 1: Write the failing tests** (`describe('Test-PcPlugin')` inside `plugins`, fixtures from `makePlugin` in `join(root, 'tp')`)
  - `it('reports what a good plugin adds', …)`: plugin with a key, a command, a menu entry, a toolbar item, `Register-PcDrive TpDrive -List {}` and `Register-PcColumn -Name TpCol -Provider FileSystem -Value { '' }` → `Status` 'ok', `Problems` empty, `Keys` `['Ctrl+Alt+T']`, `Commands` `['tp']`, `Drives` `['TpDrive']`, `Columns` `['TpCol']` (read the result through `evaluate(... | ConvertTo-Json -Compress)`).
  - `it('reports problems with their lines', …)`: entry `['Set-PcKey Ctrl+Banana copy', "throw 'boom'", 'exit']` → the loader refuses the whole file → `Problems` contains `/exit/`; a second plugin with the first two lines → `Problems` match `/Ctrl\+Banana.*line 1/` and `/boom.*line 2/`.
  - `it('reports a plugin the app would skip', …)`: `ApiVersion = '2.0'` → `Status` 'skipped', `Problems` `/ApiVersion/`; a file with `Zone.Identifier` (write `<entry>:Zone.Identifier` with `[ZoneTransfer]\r\nZoneId=3`) → `/Unblock-File/`; a missing folder → a terminating error `/not found/`.
  - `it('reports events sent while loading', …)`: entry `["New-PcSession 'x'"]` while waiting 1 s for a `newSession` event that must not come → `Problems` `/newSession.*function/`.
  - `it('leaves the app as it was', …)`: after testing the drive/column plugin, `evaluate('(Get-PSDrive TpDrive -ErrorAction Ignore) -eq $null')` is `True` and `s.request('list', {path: root})` has no `columns`.
- [ ] **Step 2: Run; expected FAIL** (`Test-PcPlugin` not recognized).
- [ ] **Step 3: Implement** as above; the runspace is opened and disposed in `EndProcessing` on the pipeline thread (its own runspace, so the threading rule holds); a missing folder or one without `plugin.psd1` is a terminating error.
- [ ] **Step 4: Run** the tests; expected PASS.
- [ ] **Step 5: Commit** `feat(plugins): Test-PcPlugin`.

### Task 3: Every shipped and sample plugin, docs, freeze

**Files:**
- Modify: `src/main/session.int.test.ts` (`describe('documented sample plugin')`), `docs/plugins.md`, `resources/plugins/README.md`, `CLAUDE.md`, README

- [ ] **Step 1: Write the test** `it('every shipped and sample plugin passes Test-PcPlugin', …)`: for each folder with a `plugin.psd1` under `resources/plugins` and `docs/plugin-sample`, `Test-PcPlugin` → `Status` 'ok', `Problems` `[]`; at least the five samples are found.
- [ ] **Step 2: Run it**; expected PASS if Task 2 is right (this is a guard, not new behavior; if a sample fails, fix the sample).
- [ ] **Step 3: Docs:** a "Checking a plugin: `Test-PcPlugin`" section (in Problems and troubleshooting); "Sharing a plugin" (zip the folder, extract into the plugins folder, `Unblock-File`, `Version`/`MinAppVersion`, overriding a shipped plugin); "ApiVersion 1" (frozen: what it covers, 1.x only adds, a breaking change is 2 and old plugins are skipped with a message); remove "Coming in later versions".
- [ ] **Step 4: Run** typecheck, lint, unit, full integration suite.
- [ ] **Step 5: Commit** `docs(plugins): ApiVersion 1, Test-PcPlugin, sharing plugins`.
