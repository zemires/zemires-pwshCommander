# Plugin API phase 2: script drives (`Register-PcDrive`, #19) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A plugin registers a drive backed by its scriptblocks; it lists, navigates, refreshes and runs F8/Shift+F6/F7/F5 in the panels, and works with `cd`/`gci`/`Get-Item` in the terminal.

**Architecture:** One C# `NavigationCmdletProvider` named `PcScript` in the bridge module. `Register-PcDrive` (C# cmdlet) creates a `PcDriveInfo` (a `PSDriveInfo` holding the plugin's scriptblocks) at global scope of the runspace it runs in; since every plugin loads in the main session, each pool runspace and the admin helper, each runspace has its own drive with its own scriptblocks (no cross-runspace scriptblock calls). The drive's root is its name, so a provider path's first segment names the drive (`Demo\a\b` ↔ `Demo:\a\b`). Item operations go through the standard cmdlets (`Remove-Item`, `Rename-Item`, `New-Item`), which the provider maps to `-Remove`/`-Rename`/`-NewItem`; copy goes through `Copy-PcDriveItem`, because `Copy-Item` refuses a destination in another provider. Listings report the drive's operations and refresh interval (`Listing.pcDrive`), and the renderer disables missing operations with a flash and re-lists on the interval.

**Tech Stack:** C# net8.0-windows (System.Management.Automation provider API), PowerShell 7, TypeScript/React renderer, vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-plugin-tools-design.md` (section "Script provider — Register-PcDrive"), issue #19.

## Global Constraints

- Threading rule: never touch the main runspace from a non-pipeline thread. Listings run in the Lister pool.
- A listing never blocks the prompt; a running command never freezes a plugin panel.
- Every UI action stays a typed, echoed command.
- Plugin code must not rely on user session state (the pool and the helper have none).
- Pin exact dependency versions; quote PowerShell literals with `q()` / `Engine.Quote`.

## Item contract (decided here; the spec leaves it to the builder)

- `-List { param($Path) }`: `$Path` is the folder inside the drive: `''` at the root, `a\b` below. Output: objects with a `Name` (unique in the folder, no `\`); a container when `IsContainer` or `PSIsContainer` is `$true`. Optional `Length` (number) and `LastWriteTime` (DateTime) show as Size and Date.
- `-Item { param($Path) }` (optional): the one item at `$Path`, or nothing. Without it the item is found by listing its parent.
- `-Remove { param($Path) }`, `-Rename { param($Path, $NewName) }`, `-NewItem { param($Path, $ItemType, $Value) }` (`$Path` = the new item), `-Copy { param($Path, $Destination) }` (`$Destination` as given: a full path in any provider).
- `-Description <string>`, `-Icon <toolbar icon name or glyph>`, `-Refresh <seconds | TimeSpan | '2s' | '500ms' | '1m'>` (at least 0.5 s).
- Failures: a scriptblock that throws becomes an error of the cmdlet that used the drive.
- Drives of plugins no longer loaded disappear on reload; registering an existing name updates it in place (the terminal may be in it).

## Review Focus

1. A drive used before the plugin pool exists: a panel restored to `Demo:\` at startup must list (the phase-1 ruling: first listings wait for the first plugin pool).
2. Two items with the same Name from `-List`: navigation and selection by name pick the first; no crash.
3. A `-List` that throws or writes nothing: an empty folder or an error flash, never a hung panel.
4. The terminal's location inside a plugin drive during "Reload plugins" (drive updated in place, `cd` still works).
5. Names with `[`, `*`, `'` from `-List`: listing, `Remove-Item -LiteralPath`, rename all work.

---

### Task 1: `PcScript` provider, `Register-PcDrive`, listing in main and pool

**Files:** Create `bridge/PwshCommander.Bridge/ScriptDrives.cs` (provider, `PcDriveInfo`, `RegisterDriveCmdlet`). Modify `Paths.cs` (`PcScript::` → `Name:\`), `Lister.cs` (`Map`: `Length`/`LastWriteTime`; `ListScript`/`List`: `pcDrive`; pool ISS provider entry), `AgentOps.cs` (cmdlet list), `plugins.ps1` (`Import-PcPlugins`: drop drives not registered again), `src/shared/protocol.ts` (`Listing.pcDrive`), tests in `session.int.test.ts` (`describe('plugin drives')`).

**Interfaces — Produces:** `PcDriveInfo { ScriptBlock List; ScriptBlock? Item, Remove, Rename, NewItem, Copy; string Icon; TimeSpan Refresh; string[] Ops }`; `ScriptDriveProvider.ProviderName = "PcScript"`; listing field `pcDrive: { name: string; ops: ('remove'|'rename'|'newItem'|'copy')[]; refresh: number /* ms, 0 = none */ }`.

- [ ] Tests (fail first): `gci Demo:\`, `cd Demo:\sub; gci`, `Get-Item Demo:\sub\leaf` in the main session; `list` of `Demo:\` and `Demo:\sub` (names, containers, `s`/`m` from Length/LastWriteTime, `parent`, `pcDrive` ops/refresh); reload with the plugin disabled removes the drive; the location inside the drive survives a reload.
- [ ] Implement; `pnpm bridge`; the tests pass; commit `feat(plugins): Register-PcDrive script drives in the session and the listing pool`.

### Task 2: operations

**Files:** `ScriptDrives.cs` (`RemoveItem`, `RenameItem`, `NewItem`, `CopyItem`, `Copy-PcDriveItem`), tests.

- [ ] Tests (fail first): `Remove-Item -LiteralPath Demo:\x -Recurse -Force`, `Rename-Item`, `New-Item -ItemType Directory`, `Copy-PcDriveItem -LiteralPath Demo:\x -Destination C:\tmp` call the scriptblocks with the documented arguments; a drive without `-Remove` fails with "Demo: cannot remove items (the plugin gave no -Remove)"; names with `[`/`'` work.
- [ ] Implement; tests pass; commit `feat(plugins): delete, rename, new item and copy on script drives`.

### Task 3: first listings wait for the plugin pool

**Files:** `Lister.cs` (no pool until the first `Ready`, 15 s fallback), `Plugins.cs` (`Publish` → `Engine.ListerReady` when unchanged), `Engine.cs`, test.

- [ ] Test (fails first): a fresh session with the demo plugin shipped; right after `hello`, `list Demo:\` succeeds.
- [ ] Implement; full plugins tests pass; commit `fix(plugins): the first listings wait for the plugins`.

### Task 4: renderer — drive menu, operations, refresh

**Files:** `src/renderer/src/lib/scriptDrive.ts` (pure: `driveOrder`, `driveLabel`, `pcDriveOp`), `store/operations.ts`, `store/actions.ts`, `store/panels.ts` (refresh timer), `lib/ps.ts` (`driveCopyCmd`), `lib.test.ts`.

- [ ] Unit tests (fail first): drive menu order FileSystem → PcScript → others, label with description; `pcDriveOp(listing, 'remove')` false when absent; `driveCopyCmd` quoting.
- [ ] Implement: F8/Shift+F6/F7/F5 check `pcDrive.ops` and flash "<Name>: has no <op>" when absent; F5 types `Copy-PcDriveItem`; F6 (move), pack, find, clipboard flash on script drives; while a panel shows a drive with `refresh > 0` and no dialog/rename is open, `reload(side)` every interval (cursor and selection kept by name).
- [ ] typecheck, lint, unit; commit `feat(plugins): script drives in the drive menu, their operations and refresh`.

### Task 5: format view, selection, list popup; docs and sample

**Files:** tests; `docs/plugins.md` (Register-PcDrive section), `docs/plugin-sample/` (a `Demo`-style drive in the sample or a second sample), `CLAUDE.md`.

- [ ] Tests: a plugin shipping a `.format.ps1xml` (`Update-FormatData` in its entry) gets its columns in `list` with `format: true`; `Select-PcItem` with drive items; `Show-PcList` of drive items (`p` is `Demo:\…`).
- [ ] Docs and sample; full suite; commit `docs(plugins): script drives`.
