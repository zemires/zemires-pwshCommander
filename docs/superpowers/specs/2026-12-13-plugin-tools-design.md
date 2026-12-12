# Plugin API and tools — design

Status: draft for review · 2026-12-13

## Intent

pwshCommander should grow tools beyond file management: process viewer, services, devices, Docker/Podman, cloud drives, multi-rename, directory sync and more. Every tool is a **PowerShell script** that uses a small set of **UI bridges**. The bridges are a **public plugin API**: users and third parties write tools the same way the shipped ones are written, and a shipped tool can do nothing a plugin cannot.

Why this way: the app's identity is that pwsh is the engine. A process panel should be `Get-Process` you can browse, not a separate world; and every UI action stays an ordinary, echoed command.

## Goals

- A stable, documented plugin API (versioned) that covers panels, actions, dialogs and lists.
- Plugins as folders with a manifest, loaded from the app (shipped) and from the user's profile.
- A first set of shipped tools built only on that API.
- The terminal sees what the panel sees: `cd Proc:\`, `gci Proc:\ | ? CPU -gt 10`, `Select-PcItem`.

## Non-goals

- A plugin marketplace, online install or auto-update of plugins (later, maybe via PSGallery).
- Plugins shipping their own HTML/JS UI.
- Plugins in other languages than PowerShell (a plugin may still load a .NET assembly itself).

## Anti-goals (failure even if it works)

- A listing that blocks the prompt, or a running command that freezes a plugin panel.
- Plugin actions that bypass the session (hidden work that is not echoed / in history).
- Plugin UI that does not look like the app (WPF windows, foreign styling).
- An API that breaks plugins on every release.

## Constraints (from the existing architecture)

- Threading rule: never touch the main runspace from a non-pipeline thread. Listings run in the `Lister` `RunspacePool`; actions run typed in the main lane.
- Pool runspaces do not see the user's session state. So the plugin file is loaded **into each pool runspace and into the main session**; it must not depend on variables the user defines.
- The renderer is sandboxed; it only draws what the bridge sends. New renderer ops go into `RENDERER_OPS`.
- Precedent: `NetworkProvider.cs` (C# `NavigationCmdletProvider`, added to the pool's `InitialSessionState`), `Show-PcList`, `Select-PcItem`, format view (`ListFormat`), `keys.ps1` DSL with per-line error reporting.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **Script-backed provider**: one generic C# `NavigationCmdletProvider` (`PcScript`) delegating to scriptblocks a plugin registers; plugin drives work in panel and terminal. | Fits "every provider works"; reuses format view, selection, menus. Plugins cannot use user session state in listings (same as `Network:`). |
| B | Panel-only data source (rows, no PSDrive). | Simpler, but the terminal cannot `cd` there — breaks the core idea. |
| C | List in the main lane. | Sees user state, but panels freeze while a command runs — violates performance. |

SHiPS (Microsoft's script-provider module) is prior art; we build our own small one rather than depend on it.

Dialogs: **declarative form** (hashtable → React dialog in the zemires style, result → typed command) chosen over WPF from script (foreign look, STA hassle) and plugin HTML (security, sandbox).

## API (decided shape; exact parameter names are the builder's call)

### Plugin package

```
plugins/<Name>/
  plugin.psd1     # Name, Version, Description, Author, MinAppVersion, ApiVersion, EntryScript
  <entry>.ps1     # dot-sourced; calls the Register-/Add-/Set-Pc* functions
```

- Shipped: `resources/plugins/` (replaced on update). User: `%APPDATA%\pwshCommander\plugins\`. A user plugin with the same name overrides the shipped one.
- Loaded after `keys.ps1`, statement by statement like keys.ps1, errors reported with file and line; one broken plugin does not stop others.
- Enable/disable per plugin in config (`disabledPlugins`), palette "Reload plugins".
- `ApiVersion` (semver major) is checked; an incompatible plugin is skipped with a message.

### Script provider — `Register-PcDrive`

```powershell
Register-PcDrive Proc -Description 'Processes' -Icon process `
  -List   { param($Path) Get-Process | ... }          # children of $Path; objects with Name, IsContainer
  -Item   { param($Path) ... }                        # optional: single item
  -Refresh 2s                                         # optional: auto-relist while shown
```

- A PSDrive in the main session and in every pool runspace. `gci`, `cd`, `Get-Item` work in the terminal.
- Items map like any provider item (format view, sizes, dates); a plugin can ship a `.format.ps1xml` for its type names so the PowerShell format view shows its columns.
- Plugin drives appear in the drive menu (Alt+F1/F2) under the disk drives.
- Optional `-Remove`, `-Rename`, `-NewItem`, `-Copy` scriptblocks map F8, Shift+F6, F7, F5 for that drive; absent ones are disabled with a flash.

### Scoped actions — `-Provider` on the keys DSL

`Set-PcKey`, `Add-PcMenuItem`, `Add-PcCommand` accept `-Provider <name[]>` (and `-Path <wildcard>` for FileSystem tools like cloud folders). Scoped entries apply only in such panels and win over unscoped ones. Actions still run typed in the session with `$sel`/`$selPaths`.

### Dialogs — `Show-PcDialog`

```powershell
Show-PcDialog -Title 'Multi-rename' -Fields @(
  @{ Name='Pattern'; Type='Text'; Default='[N]' }
  @{ Name='Regex';   Type='Bool' }
  @{ Name='Case';    Type='Choice'; Options='Keep','Lower','Upper' }
) -Preview { param($Values, $Items) ... } -Command { param($Values) "Rename-PcItems ..." }
```

- Field types: Text, Bool, Choice, Number, Path (with browse), Multiline.
- `-Preview` runs in the background lane (debounced) and returns rows shown as a table in the dialog.
- `-Command` returns the PowerShell text that is typed on OK (Shift+Enter: as job where the command supports it). The dialog never executes hidden work.

### Lists, terminals, columns

- `Show-PcList` gains `-Actions` (scoped keys for that list) so compare results / duplicates can be acted on.
- `New-PcSession -Command <string> [-Title]` opens a terminal tab running a command (container shell, `ssh`, `docker logs -f`).
- `Register-PcColumn -Provider FileSystem -Path <wildcard> -Name -Value { param($Item) }`: extra column computed in the background lane (cloud status). Must be cheap; bounded per listing.

### Documentation and testing

- `docs/plugins.md`: API reference, a sample plugin, packaging.
- `Test-PcPlugin` loads a plugin in a clean runspace and reports errors; integration tests load every shipped plugin.

## Tools (each a plugin on the API above)

Priority 1 = first release after the API; 2 = next; 3 = later.

| Tool | P | Built on |
|---|---|---|
| Processes (`Proc:`): tree by parent, CPU/memory, kill, priority, open file location, `-Refresh` | 1 | drive, scoped keys, elevation via `Invoke-PcAdmin` |
| Services (`Svc:`): start/stop/restart, startup type | 1 | drive, scoped keys |
| Multi-rename: pattern placeholders `[N] [E] [C] [YMD]`, regex, case, counter, live preview, undo log | 1 | dialog with preview, `Rename-PcItems` cmdlet |
| Directory compare & sync: compare two panels (name/size/date/optional hash), one-way/two-way, result list, sync as job | 1 | dialog, list with actions, jobs |
| Docker/Podman (`Container:`): containers, images, volumes; start/stop/rm, logs, shell in new tab; engine autodetect | 1 | drive, `New-PcSession` |
| Cloud drives: OneDrive/Files-On-Demand status column (online-only / available / pinned), "Always keep on device" / "Free up space" (`attrib +P/-U`), Google Drive / Dropbox folders detected | 2 | `Register-PcColumn`, `-Path` scoped keys |
| Devices (`Dev:`): by class, enable/disable, driver info | 2 | drive, admin |
| Installed apps (`Apps:`): winget list/upgrade/uninstall | 2 | drive |
| Startup items & scheduled tasks (`Startup:`, `Tasks:`) | 2 | drive |
| Disk usage: folder sizes as a sorted list / treemap-like bars | 2 | list, `dirSize` |
| Duplicate finder: size → hash, result list with keep/delete | 2 | dialog, list with actions |
| Checksums: create/verify `.sha256`, compare two files | 2 | commands, list |
| Environment variables (`Env:` actions: edit user/machine vars persistently) | 3 | scoped keys, dialog |
| Event logs (`Log:`) | 3 | drive |
| Network ports (`Ports:`): listening/established with owning process, kill | 3 | drive |
| SFTP/SSH remote (`Sftp:`) | 3 | drive (needs a client; open question) |
| Azure Blob / S3 (`Blob:`) | 3 | drive (Az/AWS modules if installed) |
| Git status column and actions in repos | 3 | `Register-PcColumn`, scoped keys |

## Left to the builder

- Exact cmdlet/parameter names, the item mapping contract for `-List` objects, how scriptblocks reach pool runspaces (re-dot-source the plugin file per runspace is the expected path).
- `-Refresh` mechanics (timer in the renderer vs. bridge event).
- Dialog layout details within the design system.

## Calls made during review (correct if wrong)

- **Native code:** tools may need speed or native APIs (hashing, bulk rename, cloud-file state, process tree). Such code goes into the bridge as **general, public cmdlets** (`Get-PcFileHash`, `Rename-PcItems`, `Get-PcCloudState`, …), documented as part of the API, so plugins can use them too. Plugins may also ship their own assemblies (`Assemblies` in `plugin.psd1`, loaded into main, pool and admin helper; the loader copies nothing, so a locked dll only blocks updating that plugin).
- **`Show-PcDialog` is fire-and-forget:** it returns at once; on OK the `-Command` result is typed in the main lane, `-Preview` runs in the pool. Both scriptblocks are sent as text, so they may only rely on functions of the plugin file and their `$Values`/`$Items` parameters, not on closures. This keeps the pipeline thread free and every action a visible command.
- **ApiVersion 1** covers the new cmdlets **and** the existing public surface: `Set-PcKey`, `Add-PcMenuItem`, `Add-PcCommand`, `Show-PcList`, `Select-PcItem`, `Invoke-PcAdmin`, `Start-PcJob`, `Set-PcClipboard`, the archive cmdlets, `Find-PcItem`, the selection variables, and the documented action ids. Renames or clean-ups happen before the freeze. Internal `__pc*` names stay private.
- **Admin helper loads plugins** (minus `disabledPlugins`, no profile), so `Invoke-PcAdmin { Stop-Process … }` in a `Proc:` panel and plugin functions work elevated.

## Open questions

- SFTP: which client (OpenSSH `sftp` driven by script, or Posh-SSH module)? Decided in its own issue.

## Decided: plugin trust

No approval prompt (owner's decision): user plugins load like `startup.ps1` and `$PROFILE`, since whoever can write there already controls the session. One guard: a plugin with any file carrying a Mark of the Web (`Zone.Identifier`, i.e. downloaded) is skipped with a message suggesting `Unblock-File`, matching PowerShell's `RemoteSigned` default.
