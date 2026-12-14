# Plugin API phase 1: plugin packages and loader (#18) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Load PowerShell plugin packages (shipped and user) into the main session, every Lister pool runspace and the admin helper, with per-line error reporting, MOTW/ApiVersion/disabled checks, a Settings tab and a "Reload plugins" action.

**Architecture:** Discovery and checks are C# (`Plugins.cs`), so main, pool and admin helper decide the same way. The keys DSL moves out of `init.ps1` into `dsl.ps1`, and the statement-by-statement loader into `plugins.ps1`; both are dot-sourced in all three places, so a plugin's `Set-PcKey`/`Add-PcCommand` calls (and later `Register-PcDrive`) work everywhere. Main loads plugins inside `$__pcLoadKeys`, after the two keys files and before `Publish-PcKeys`; the pool loads them from an `InitialSessionState` startup script; the admin helper loads them in its bootstrap command.

**Tech Stack:** C# net8.0-windows bridge, PowerShell 7.4, Electron/TypeScript, React, vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-plugin-tools-design.md` (section "Plugin package"), GitHub issue #18.

Later phases (#19 drives, #20 scoped keys, #21 dialogs, #22 list actions/sessions/columns, #23 freeze and docs) get their own plan files once this phase is merged into the branch; they build on the names produced here.

## Global Constraints

- Package = folder with `plugin.psd1` (Name, Version, Description, Author, MinAppVersion, ApiVersion, EntryScript, optional Assemblies) and an entry `.ps1`.
- Shipped plugins: `resources/plugins/` (extra resource `plugins`, replaced on update). User plugins: `%APPDATA%\pwshCommander\plugins\`. A user plugin of the same Name (case-insensitive) overrides the shipped one.
- Loaded after `keys.ps1`, statement by statement; errors reported with file and line; one broken plugin does not stop the others.
- Loaded into main session, every Lister pool runspace, the admin helper (no profile).
- `ApiVersion` major checked against the app's API major **1**; incompatible plugin skipped with a message.
- No trust prompt. Any file in the plugin folder with a `Zone.Identifier` stream → plugin skipped with a hint to `Unblock-File`.
- `disabledPlugins` in config.json (Settings UI), palette action "Reload plugins".
- Quote PowerShell literals with `q()` (TS) / `Engine.Quote` (C#). Pin exact dependency versions (none are added here).

## Review Focus

1. A plugin that throws while loading in a **pool** runspace must not make the runspace fail to open: listings keep working. (Task 3 test `pool keeps listing with a broken plugin`.)
2. "Reload plugins" while a listing runs: the old pool is disposed only after its running requests end, so the listing completes. (Task 3 test `reload during a listing`.)
3. No plugin folders at all (fresh install, empty env vars): no errors, `plugins` event with `[]`. (Task 4 test `no plugins, no errors`.)
4. Manifest mistakes (missing EntryScript file, Name with spaces/quotes, unparsable psd1) skip only that plugin with a message naming the folder. (Task 1 tests.)
5. Disabled list containing names with quotes reaches pwsh intact (Task 5 test for `ps.loadKeysCmd`).

---

### Task 1: C# plugin discovery (`Plugins.cs`)

**Files:**
- Create: `bridge/PwshCommander.Bridge/Plugins.cs`
- Test: `src/main/session.int.test.ts` (new `describe('plugins')`, discovery cases run through `[PwshCommander.Bridge.Plugins]::Discover` via a silent `run` that writes JSON to a temp file)

**Interfaces:**
- Produces:
  - `public sealed record PluginInfo(string Name, string Version, string Description, string Author, string Dir, string EntryScript, string[] Assemblies, string Source /* "shipped" | "user" */, string Status /* "ok" | "disabled" | "overridden" | "skipped" */, string? Message)`; `EntryScript` and `Assemblies` are full paths.
  - `public static class Plugins` with `public const int ApiMajor = 1;`, `public static PluginInfo[] Discover(string? shippedDir, string? userDir, string[] disabled, string? appVersion)`, `public static PluginInfo[] Current { get; }` (empty until Publish), `public static void Publish(PluginInfo[] list, string? shippedDir, string? userDir, string[] disabled, string? appVersion)` (sets Current and the options, reloads the Lister pool (Task 3), sends `{t:'plugins', plugins}`), `public static string AdminBootstrap()` (Task 4).

- [ ] **Step 1: Write failing integration tests** in a new `describe('plugins')` with a helper `discover(shipped, user, disabled)` that runs `[PwshCommander.Bridge.Plugins]::Discover(...) | ConvertTo-Json -Depth 4 | Set-Content <tmp>` silently and parses it. A helper `makePlugin(root, folder, manifest: Record<string,string>, entry: string)` writes `plugin.psd1` and the entry file. Cases:
  - `discovers shipped and user plugins, user overrides by name`: shipped `Sample` (1.0.0) and `Other`, user `sample` (2.0.0) → user Sample `ok`, shipped Sample `overridden`, Other `ok`; result sorted by Name, then shipped before user.
  - `skips a plugin with a Mark of the Web`: `writeFileSync(entry + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n')` → `skipped`, Message contains `Unblock-File` and the folder path.
  - `skips an incompatible ApiVersion`: `ApiVersion = '2.0'` → `skipped`, Message `needs plugin API 2; this app has 1.`
  - `skips MinAppVersion above the app`: MinAppVersion `9.0.0`, appVersion `1.2.0` → `skipped`; appVersion `0.0.0-dev` or empty → `ok` (dev builds skip the check).
  - `skips bad manifests`: no psd1 → folder ignored (not listed); psd1 that does not parse, missing `EntryScript` file, Name not matching `^[A-Za-z0-9._-]+$`, missing ApiVersion → `skipped` with the reason.
  - `marks disabled plugins`: disabled `@('OTHER')` → Other `disabled` (case-insensitive).
- [ ] **Step 2: Run** `pnpm bridge; pnpm exec vitest run --config vitest.int.config.ts -t "plugins"` — Expected: FAIL (`Unable to find type [PwshCommander.Bridge.Plugins]`).
- [ ] **Step 3: Implement `Plugins.Discover`.** Parse `plugin.psd1` with `Parser.ParseFile` and the first `HashtableAst`'s `SafeGetValue()` (no runspace). Version strings parse with `Version.TryParse` after cutting a `-prerelease` suffix. MOTW: any file under the folder (recursive) for which `ArchivePath.ReadMotw` (or a `File.Exists(path + ":Zone.Identifier")` helper) finds a stream; message: `downloaded files are blocked (Mark of the Web): Get-ChildItem -LiteralPath '<dir>' -Recurse | Unblock-File`. A missing directory gives no entries and no error.
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugins): discover plugin packages (manifest, MOTW, ApiVersion, overrides)`.

### Task 2: Split the DSL and the statement loader out of `init.ps1`; load plugins in main

**Files:**
- Create: `bridge/PwshCommander.Bridge/dsl.ps1` (init.ps1's `Reset-PcKeys` … `Clear-PcKeys`, unchanged), `bridge/PwshCommander.Bridge/plugins.ps1`
- Modify: `bridge/PwshCommander.Bridge/init.ps1` (dot-source both; `$__pcLoadKeys` uses the loader), `PwshCommander.Bridge.csproj` (copy `dsl.ps1`, `plugins.ps1`, `pool.ps1`), `bridge/PwshCommander.Bridge/Engine.cs` (`SendPlugins`), `bridge/PwshCommander.Bridge/AgentOps.cs` (the files it defines functions from also include `dsl.ps1`, so the agent's capability list keeps the DSL syntax it had)
- Test: `src/main/session.int.test.ts`

**Interfaces:**
- Consumes: `Plugins.Discover`, `Plugins.Publish` (Task 1).
- Produces:
  - `function global:Invoke-PcStatements([string]$Path, [string]$Leaf)`: the body of today's per-file loop (parse, run each `EndBlock` statement dot-sourced, report `"${Leaf}: <message> (line N)"` into `$__pcKeys.errors`, promote new functions and non-`__pc*` variables to global).
  - `function global:Import-PcPlugins([PwshCommander.Bridge.PluginInfo[]]$Plugins)`: for each `Status -eq 'ok'`: `Add-Type -LiteralPath` each assembly (an error is reported and skips the plugin), set `$global:PcPlugin` to the info while its entry runs (removed afterwards), `Invoke-PcStatements $_.EntryScript "plugin $($_.Name) ($(Split-Path -Leaf $_.EntryScript))"`; for `skipped` adds `"plugin $($_.Name): $($_.Message)"` to the errors.
  - init.ps1 globals: `$__pcShippedPluginsPath` (`$env:PWSHCMD_SHIPPED_PLUGINS`, else `<bridge>\..\plugins` full path), `$__pcPluginsPath` (`$env:PWSHCMD_PLUGINS`), `$__pcDisabledPlugins` (`$env:PWSHCMD_DISABLED_PLUGINS -split '\|'`, empty entries dropped). `$__pcLoadKeys` keeps these four names when it cleans up `__pc*` variables.
  - `Engine.SendPlugins(PluginInfo[])` → `{t:'plugins', plugins:[{name, version, description, author, dir, source, status, message}]}` (camelCase).
- [ ] **Step 1: Write failing integration tests** (a second `PwshSession` started in the `plugins` describe with `shippedPluginsPath`/`pluginsPath` options from Task 5, or, until Task 5 lands, `process.env.PWSHCMD_SHIPPED_PLUGINS`/`PWSHCMD_PLUGINS` set before `start()`):
  - `loads plugins in the main session after keys.ps1`: shipped `Sample` defines `function Get-PcSample { 'shipped' }` and `Add-PcCommand sample { Get-PcSample }`; the startup `keys` event has command `sample`; the `plugins` event lists Sample `ok`; a silent `run` of `Get-PcSample | Set-Content <tmp>` writes `shipped`; user `Sample` returning `'user'` overrides it.
  - `reports plugin errors with file and line, other plugins still load`: `Broken` entry = `"function Get-PcBroken { 1 }", "throw 'boom'", "Set-PcKey Ctrl+Banana copy", "Add-PcCommand afterBoom { 1 }"` → errors contain `plugin Broken (entry.ps1): boom (line 2)` and a `Ctrl+Banana` error with `(line 3)`; command `afterBoom` and Sample's `sample` both exist.
  - `$PcPlugin is set while the entry runs`: entry `$script:root = $PcPlugin.Dir; function Get-PcRoot { $root }` → `Get-PcRoot` returns the folder; `$PcPlugin` is `$null` afterwards.
  - `reload keeps the keys tests green`: run the existing `keys.ps1` describe unchanged (DSL move must not change behaviour).
- [ ] **Step 2: Run** `pnpm bridge; pnpm exec vitest run --config vitest.int.config.ts -t "plugins|keys.ps1"` — Expected: new tests FAIL, keys tests PASS.
- [ ] **Step 3: Implement** the move and the loader. In `$__pcLoadKeys`, after the keys files: `$__pcPlugins = [PwshCommander.Bridge.Plugins]::Discover($__pcShippedPluginsPath, $__pcPluginsPath, @($__pcDisabledPlugins), $env:PWSHCMD_VERSION)`, `[PwshCommander.Bridge.Plugins]::Publish($__pcPlugins, $__pcShippedPluginsPath, $__pcPluginsPath, @($__pcDisabledPlugins), $env:PWSHCMD_VERSION)`, `Import-PcPlugins $__pcPlugins`, then `Publish-PcKeys` as before. `Publish-PcKeys`/`Publish-PcColors` stay in init.ps1 (main only).
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugins): load plugins in the main session after keys.ps1`.

### Task 3: Plugins in every Lister pool runspace; reloadable pool

**Files:**
- Create: `bridge/PwshCommander.Bridge/pool.ps1` (`. dsl.ps1; . plugins.ps1; Reset-PcKeys; Import-PcPlugins ([PwshCommander.Bridge.Plugins]::Current)`, all wrapped so nothing escapes: it must never throw)
- Modify: `bridge/PwshCommander.Bridge/Lister.cs`, `bridge/PwshCommander.Bridge/Engine.cs` (expose the lister to `Plugins.Publish`)
- Test: `src/main/session.int.test.ts`

**Interfaces:**
- Consumes: `Plugins.Current` (Task 1), `Import-PcPlugins` (Task 2).
- Produces: `Lister.Reload()`: builds a new `RunspacePool` from the same `InitialSessionState` (now with `iss.StartupScripts.Add(<bridge dir>\pool.ps1)`), swaps it in, and disposes the old one when its count of running requests reaches 0 (count incremented/decremented around every pool use in `Run`/`List`/`Read`/`DirSize`/`Drives`/`AgentOps.Find`). `internal static Lister? Engine.Lister`.
- [ ] **Step 1: Write failing integration tests**:
  - `loads plugins in pool runspaces`: plugin `Probe` entry = `Add-Content -LiteralPath (Join-Path $PcPlugin.Dir 'loads.txt') "$PID $([runspace]::DefaultRunspace.InstanceId)"`. After startup and one `list` request, `loads.txt` has ≥ 2 lines with the session's pid and ≥ 2 distinct runspace ids.
  - `pool keeps listing with a broken plugin`: with `Broken` (Task 2) present, `list` of the temp dir still returns its items.
  - `reload during a listing`: start `request('dirSize', {path: <dir with 2000 small files>})`, then silent `. $__pcLoadKeys`; the dirSize resolves with the right count and a following `list` works.
- [ ] **Step 2: Run** `pnpm bridge; pnpm exec vitest run --config vitest.int.config.ts -t "plugins"` — Expected: the three FAIL.
- [ ] **Step 3: Implement** `Lister.Reload` and the startup script (verify on first run that `StartupScripts` runs at global scope so promoted functions are visible to later pipelines; if not, run `pool.ps1` in each runspace with `Runspace.DefaultRunspace`-free code from `Lister` on first use instead, and note it in a comment).
- [ ] **Step 4: Run** the same command plus the whole `pnpm test:int` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugins): load plugins in the listing pool, reload it on plugin reload`.

### Task 4: Plugins in the admin helper

**Files:**
- Modify: `bridge/PwshCommander.Bridge/Admin.cs:64-66`, `bridge/PwshCommander.Bridge/Plugins.cs`
- Test: `src/main/session.int.test.ts` (in `describe('plugins')`; `PWSHCMD_ADMIN_NOELEVATE=1` is already set)

**Interfaces:**
- Consumes: the options stored by `Plugins.Publish`.
- Produces: `Plugins.AdminBootstrap()` returns PowerShell text `. '<dsl.ps1>'; . '<plugins.ps1>'; Reset-PcKeys; Import-PcPlugins ([PwshCommander.Bridge.Plugins]::Discover(<q shipped>, <q user>, @(<q disabled…>), <q appVersion>))` (all literals through `Engine.Quote`), inserted in the helper script after `. helpers.ps1` and before `AdminHost::Serve`. A running helper keeps the plugins it started with; `Plugins.Publish` stops it (`AdminClient.Reset`) only if the list of ok plugins changed, so the next `Invoke-PcAdmin` starts one with the new set.
- [ ] **Step 1: Write failing test** `loads plugins in the admin helper`: with `Probe` present, a typed `Invoke-PcAdmin { Get-Command Get-PcSample | Out-Null; 'ok' }` succeeds, and `loads.txt` gains a line whose pid is not the session's.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `plugins` and `administrator` describes — Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugins): load plugins in the administrator helper`.

### Task 5: Main process, config, packaging

**Files:**
- Modify: `src/main/session.ts` (`SessionOptions.pluginsPath?`, `shippedPluginsPath?`, `disabledPlugins?: string[]` → env `PWSHCMD_PLUGINS`, `PWSHCMD_SHIPPED_PLUGINS`, `PWSHCMD_DISABLED_PLUGINS` joined with `|`), `src/main/configFiles.ts` (`pluginsDir()`: `%APPDATA%\pwshCommander\plugins`, not created), `src/main/index.ts` (`createSession` passes them, `disabledPlugins` from the merged config; `IPC.openPlugins` creates the folder and `shell.openPath`s it), `src/shared/ipc.ts`, `src/preload/index.ts`, `src/shared/config.ts` (`disabledPlugins: string[]`, default `[]`, merge keeps only strings), `src/shared/protocol.ts` (`PluginInfo`, event `{ t: 'plugins'; plugins: PluginInfo[] }`), `electron-builder.yml` (`resources/plugins` → `plugins`), Create `resources/plugins/README.md` (one paragraph: shipped plugins live here; user plugins go to `%APPDATA%\pwshCommander\plugins`; link to `docs/plugins.md`, written in phase 6)
- Test: `src/renderer/src/lib/lib.test.ts` (config), `src/main/session.int.test.ts`

**Interfaces:**
- Produces (TS): `interface PluginInfo { name: string; version: string; description: string; author: string; dir: string; source: 'shipped' | 'user'; status: 'ok' | 'disabled' | 'overridden' | 'skipped'; message: string | null }`; `Config.disabledPlugins: string[]`; `window.pc.openPlugins(): Promise<void>`.
- [ ] **Step 1: Write failing tests**: unit `mergeConfig keeps disabledPlugins strings only` (`{disabledPlugins: ['a', 3, null, 'b']}` → `['a','b']`; non-array → `[]`); integration `no plugins, no errors` (session with `pluginsPath` and `shippedPluginsPath` pointing at missing folders → `plugins` event `[]`, keys `errors` `[]`); switch the Task 2–4 tests from `process.env` to the new options.
- [ ] **Step 2: Run** `pnpm test` and the `plugins` integration tests — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm typecheck; pnpm lint; pnpm test` and the integration tests — Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugins): plugin folders, disabledPlugins config, packaging`.

### Task 6: Renderer: plugin state, "Reload plugins", Settings → Plugins tab

**Files:**
- Modify: `src/renderer/src/lib/ps.ts` (`loadKeysCmd`), `src/renderer/src/store/types.ts` (`plugins: PluginInfo[]`), `src/renderer/src/store/sessions.ts` (`case 'plugins'`: active session only → `set({plugins})`), `src/renderer/src/store/actions.ts` (`reloadPlugins: 'Reload plugins'`, `openPlugins: 'Open plugins folder'`; `reloadKeys` and `reloadPlugins` both run `ps.loadKeysCmd(config.disabledPlugins)` silently), `src/renderer/src/Settings.tsx` (tab `'plugins'`; Ctrl+Tab cycles general → agent → plugins), Create `src/renderer/src/SettingsPlugins.tsx`
- Test: `src/renderer/src/lib/lib.test.ts`

**Interfaces:**
- Consumes: `PluginInfo`, `Config.disabledPlugins`, `window.pc.openPlugins` (Task 5).
- Produces: `ps.loadKeysCmd(disabled: string[]): string` → `` `$global:__pcDisabledPlugins = @(${disabled.map(q).join(', ')}); . $__pcLoadKeys` ``.
- Settings → Plugins: one row per plugin (name, version, author, source; message in a muted line for skipped/overridden; description as the row's title), a checkbox "Enabled" (`<Mn>` accelerator not needed per row) that edits the draft `disabledPlugins` (disabled for `skipped` and `overridden` rows), an empty-state line "No plugins. Put plugin folders in %APPDATA%\pwshCommander\plugins.", and a button "Open plugins folder" (`data-accel="o"`). On Save, when `disabledPlugins` changed, dispatch `reloadPlugins` after the config is saved.
- [ ] **Step 1: Write failing unit test** `loadKeysCmd quotes disabled names`: `ps.loadKeysCmd(['a', "b'c"])` → `"$global:__pcDisabledPlugins = @('a', 'b''c'); . $__pcLoadKeys"`; `ps.loadKeysCmd([])` → `"$global:__pcDisabledPlugins = @(); . $__pcLoadKeys"`.
- [ ] **Step 2: Run** `pnpm exec vitest run -t "loadKeysCmd"` — Expected: FAIL.
- [ ] **Step 3: Implement** the command, store, actions and the tab, using the design-system tokens like `SettingsAgent.tsx`.
- [ ] **Step 4: Run** `pnpm typecheck; pnpm lint; pnpm test` — Expected: PASS. Then drive the app (`pnpm dev`, back up `%APPDATA%\pwshCommander\config.json` first) with a sample user plugin: it appears in Settings → Plugins, unticking it and saving removes its command from the palette, "Reload plugins" brings back a re-enabled one.
- [ ] **Step 5: Commit** `feat(plugins): Settings → Plugins tab and Reload plugins`.

### Task 7: Documentation

**Files:**
- Modify: `CLAUDE.md` (new section "Plugins" after "Keyboard": folders, manifest keys, load order and places, `$PcPlugin`, checks, `plugins` event, Settings tab, actions; the `dsl.ps1`/`plugins.ps1`/`pool.ps1` split under Architecture; `resources/plugins` in the `pnpm dist` extra resources list)
- [ ] **Step 1:** Write the section in the file's style (facts, names, no marketing).
- [ ] **Step 2: Run** `pnpm typecheck; pnpm lint; pnpm test; pnpm test:int` — Expected: all PASS.
- [ ] **Step 3: Commit** `docs: plugin loader`.
