# Oh My Posh prompt

A shipped plugin that sets the terminal's prompt with [Oh My Posh](https://ohmyposh.dev), offers to install it with
winget when it is missing, and brings a theme `pwshCommander` modelled on `ohmyposhv3-v2`.

Status: implemented (`resources/plugins/OhMyPosh`). Tested on 2026-12-23 with Oh My Posh 24.8.0 and
33.4.4 (the current winget version) on the development machine.

## Feasibility

**Feasible as a script-only plugin, with no change to the bridge, the app or the plugin API.** The main cost is time
per prompt (below).

Checked in a real bridge session (ConPTY, `init.ps1`, a temporary plugin), with both versions unless noted:

| Question | Result |
|---|---|
| Does `oh-my-posh init pwsh … \| Invoke-Expression` work from a plugin's entry script? | Yes, at start and on "Reload plugins" (which runs in a function scope): the module imports itself globally. |
| Does it replace a prompt `$PROFILE` set with Oh My Posh? | Yes, after `Remove-Module oh-my-posh-core`. |
| Can it be turned off in a running session? | Yes, `Remove-Module` restores the prompt from before. |
| Do typed commands still report success and failure to the app? | Yes, both. |
| Do partly typed input and a shrinking terminal survive the redraws? | Yes (33.4.4). |
| Can the plugin tell the terminal from the listing pool? | Yes, `$Host.Name`: `ConsoleHost` against `Default Host`. |
| Do glyphs arrive? | Yes, `init.ps1` sets UTF-8. Icons need a Nerd Font (see Font). |

### Cost per prompt

Oh My Posh normally starts a process for every prompt. pwshCommander draws a prompt after each command **and after each
panel navigation** (the silent `cd`), so navigation pays for it too. Median time of one silent `cd` with its redraw:

| Prompt | Plain folder | Git repository |
|---|---|---|
| Plain PowerShell prompt | 3 ms | 1 ms |
| 24.8.0 | 83 ms | 131 ms |
| 33.4.4 | 91–100 ms | 131–137 ms |
| **33.4.4, streaming, with our wrapper** | **8 ms** | **39 ms** |

- The listing is on the background lane, so the panel itself does not wait. The next command does.
- `dotnet --version` alone takes 63 ms in folders with .NET files; the theme caches it for an hour.

**Streaming** (`"streaming": 100` in the theme, a beta feature) keeps one `oh-my-posh serve` process per session and
fills in slow segments later. On its own it **does not work in pwshCommander**: the prompt stayed on an old folder in 6
of 8 navigations, and also after commands the app typed. Oh My Posh returns its cached prompt until its own Enter key
handler resets the state, and the app's `cd` and `AcceptLine` do not go through that handler. With the wrapper under
"Streaming" below, 0 of 8 were stale. Removing the module also ends the `serve` process.

### Version differences

winget installs 33.4.4 today; users may still have an older one.

- **It is an MSIX package.** `oh-my-posh.exe` is an alias in `%LOCALAPPDATA%\Microsoft\WindowsApps`, which is normally on
  PATH already.
- **Upgrading removes `%LOCALAPPDATA%\Programs\oh-my-posh`** with its themes, but the user variable `POSH_THEMES_PATH`
  still points there. The new package has no `ohmyposhv3-v2`. We ship our own theme file and never use that variable.
- **Its init script returns early when the module is already loaded**, so a theme switch must remove the module first.
- **`properties` became `options`** (config version 4). Version 3 files are migrated when read: the draft theme renders
  the same segments and text in both versions.
- Its init runs a generated script file, which an `AllSigned` execution policy refuses.

## Design

### Behaviour

The plugin is `resources/plugins/OhMyPosh`, on by default but **inert until the user turns the prompt on**. Shipping it
active would change everybody's prompt, and a question at every start would be a nuisance.

| Command (palette) | Id | Does |
|---|---|---|
| Oh My Posh prompt… | `ohmyposh` | Opens the dialog below. |
| Turn off the Oh My Posh prompt | `ohmyposh-off` | Types `Disable-OhMyPosh`. |
| Edit the Oh My Posh theme | `ohmyposh-edit` | Copies the shipped theme to the user's folder if needed, selects it and opens it. |

**Installed:** a dialog with the theme (`pwshCommander`, or a file) types `Enable-OhMyPosh [-Theme <path>]`.

**Not installed:** the same command opens "Oh My Posh is not installed. Install it?" with the theme, a "Nerd Font"
checkbox (only when none is found) and the exact line as the preview. **Install** types it visibly in the terminal:

```powershell
winget install JanDeDobbeleer.OhMyPosh --source winget; Enable-OhMyPosh
```

- winget's agreement questions, progress and errors show in the terminal. We do not pass
  `--accept-package-agreements`; accepting is up to the user.
- Cancel does nothing and is not remembered, since the question only follows the user's own command.
- Without winget, the dialog is replaced by an error with the link to the installation page.
- `Enable-OhMyPosh` looks for the program again. If the install failed, it says so and saves nothing.

If the prompt is on but Oh My Posh has since been uninstalled, start prints one line naming the palette command and keeps
the normal prompt. It does not ask.

### Functions

Names avoid Oh My Posh's own `*-Posh*` functions.

- `Find-OhMyPosh`: PATH, then `%LOCALAPPDATA%\Microsoft\WindowsApps`, then `%LOCALAPPDATA%\Programs\oh-my-posh\bin`. A
  session started before the install has the old PATH, so the folder found is added to `$env:PATH` of the session.
- `Enable-OhMyPosh [-Theme]`: starts the prompt, then saves the setting.
- `Disable-OhMyPosh`: saves the setting, then removes the module.
- `Start-OhMyPosh` (internal), the only place that runs the init:

```powershell
if (Get-Module oh-my-posh-core) { Remove-Module oh-my-posh-core -Force }
& $exe init pwsh --config $theme | Invoke-Expression
```

`--config` gets the full path: a bare `pwshCommander.json` would be looked up in the current folder.

### Settings and loading

- The setting is `%APPDATA%\pwshCommander\ohmyposh.psd1` (`@{ Enabled = $true; Theme = '' }`), next to keys.ps1 like the
  Media plugin's presets. `Theme = ''` is the shipped theme, so app updates reach it. An edited copy is
  `%APPDATA%\pwshCommander\pwshCommander.omp.json`.
- The entry script defines functions and commands everywhere, and calls `Start-OhMyPosh` only when the setting is on
  and the session is the terminal's: `$Host.Name` is `ConsoleHost` and init.ps1's `__PwshCmd_OnWake` exists. The second
  test excludes the administrator helper, a console pwsh of its own.
- Starting a process while loading departs from the rule in docs/plugins.md. It is needed (the prompt must exist before
  the first one is drawn), happens only when the user turned it on, and adds about 170 ms to a new tab.
- Plugins load after `$PROFILE`, so an enabled plugin wins over a prompt set there. The profile is never edited. A
  profile that also starts Oh My Posh costs its start time twice; the docs say to remove that line.
- Reload skips the init when the module is loaded with the same theme and file time.
- Disabling the plugin in Settings applies to new tabs, since plugins have no unload hook. `ohmyposh-off` is immediate.

### Streaming

The shipped theme sets `"streaming": 100`; 24.8.0 has no such setting. After the init, `Start-OhMyPosh` wraps the
`prompt` function: when the folder or the last history id differs from the previous call, it asks for a fresh prompt.

```powershell
$key = "$PWD|$((Get-History -Count 1).Id)"
if ($key -ne $global:OhMyPoshState.Key) {
    $global:OhMyPoshState.Key = $key
    if ($global:_ompStreamingState) { $global:_ompStreamingState.State = 'NEW' }
}
```

- The wrapper must hand on `$?`, or the result segment is wrong after a failure. Oh My Posh takes the status from
  `$global:NVS_ORIGINAL_LASTEXECUTIONSTATUS` instead when that is a bool, so the wrapper sets it for the call.
- `Disable-OhMyPosh` puts back the prompt saved before the init, since Oh My Posh restores it only if its own function
  is still in place.
- **`_ompStreamingState` is internal to Oh My Posh** and may change. If it is missing although streaming is on,
  `Start-OhMyPosh` starts again with `POSH_DISABLE_STREAMING` set: slower, but never stale.

### Values from pwshCommander

The same wrapper sets these environment variables before each fresh prompt, for the shipped theme and for users' own
(`{{ .Env.PWSHCMD_TARGET }}`):

| Variable | Value | Shipped theme |
|---|---|---|
| `PWSHCMD_DRIVE` | `$PWD.Drive.Name` (`HKCU`, `S3`, `C`); unset for a location without a drive | Yes, outside the file system |
| `PWSHCMD_SEL_COUNT` | `$selPaths.Count` from 2 up, else unset: with nothing selected, `$selPaths` is the item under the cursor, so 1 would be ambiguous | No |
| `PWSHCMD_TARGET` | `$target`, the inactive panel's folder | No |

- **Count and target are as of the last prompt.** Selecting files or navigating the other panel does not redraw it, and
  a redraw per selection change would cost 8–39 ms per key. docs/plugins.md must say so. The panels show both live, so
  the shipped theme leaves them out.
- The count reads `$selPaths`, not `$sel`, which would look up every item on disk.
- Programs started from the terminal inherit the variables. `Disable-OhMyPosh` removes them.

### Theme

`pwshCommander.omp.json`: the segments, order and shapes of `ohmyposhv3-v2` plus a duration, in the zemires colours.

| Segment | Reference | pwshCommander |
|---|---|---|
| Path (folder name) | white on pink `#ff479c` | `#07151b` on cyan `#00b6f1` |
| Git | `#193549` on `#fffb38` | `#141210` on yellow `#ffd93d` |
| .NET version | white on `#6CA35E` | `#141210` on green `#6cc77e`, cached 1 h |
| Administrator | white on `#ffff66` (hard to read) | `#141210` on orange `#ff9f45` |
| Result, success | white on `#2e9599` | white on warm grey `#423b36` |
| Result, failure | white on `#f1184c` | `#141210` on red `#ff7a7a`, with the exit code |

Deliberate differences:

- **Git and .NET are hidden outside the file system** (`{{ if not .PSWD }}`). In `HKCU:\` or `Az:\`, Oh My Posh falls
  back to the process's folder and shows the branch of an unrelated repository. This happened in the test.
- **The upstream icon is off.** It adds a lookup per prompt and little information.
- **The exit code is shown** after a failure.
- **The drive is shown outside the file system** (`HKCU: Software`, `S3: bucket`; just `HKCU:` at its root), since the
  folder name alone looks like a folder on disk.
- **Commands of 2 s and more show their duration** (`4s`), white on `#2e2824`, before the result.

The draft renders correctly in both versions in a repository, in a .NET folder, in the registry and after a failure
(the drive and the duration were added later and tested with 33.4.4 only):

```json
{
  "$schema": "https://raw.githubusercontent.com/JanDeDobbeleer/oh-my-posh/main/themes/schema.json",
  "version": 3,
  "streaming": 100,
  "final_space": true,
  "blocks": [
    {
      "type": "prompt",
      "alignment": "left",
      "segments": [
        {
          "type": "path",
          "style": "diamond",
          "leading_diamond": "\ue0b6",
          "trailing_diamond": "\ue0b0",
          "foreground": "#07151b",
          "background": "#00b6f1",
          "template": " \ue5ff {{ if and .PSWD .Env.PWSHCMD_DRIVE }}{{ .Env.PWSHCMD_DRIVE }}:{{ if not (hasSuffix \":\" (trimSuffix \"\\\\\" .PSWD)) }} {{ .Path }}{{ end }}{{ else }}{{ .Path }}{{ end }} ",
          "properties": { "style": "folder" }
        },
        {
          "type": "git",
          "style": "powerline",
          "powerline_symbol": "\ue0b0",
          "foreground": "#141210",
          "background": "#ffd93d",
          "template": "{{ if not .PSWD }} {{ .HEAD }}{{ if .BranchStatus }} {{ .BranchStatus }}{{ end }}{{ if .Working.Changed }} \uf044 {{ .Working.String }}{{ end }}{{ if and (.Staging.Changed) (.Working.Changed) }} |{{ end }}{{ if .Staging.Changed }} \uf046 {{ .Staging.String }}{{ end }} {{ end }}",
          "properties": { "fetch_status": true, "fetch_upstream_icon": false }
        },
        {
          "type": "dotnet",
          "style": "powerline",
          "powerline_symbol": "\ue0b0",
          "foreground": "#141210",
          "background": "#6cc77e",
          "template": "{{ if not .PSWD }} \ue70c{{ if .Full }} {{ .Full }}{{ end }} {{ end }}",
          "properties": { "fetch_version": true, "cache_duration": "1h" }
        },
        {
          "type": "root",
          "style": "powerline",
          "powerline_symbol": "\ue0b0",
          "foreground": "#141210",
          "background": "#ff9f45",
          "template": " \uf0e7 "
        },
        {
          "type": "executiontime",
          "style": "powerline",
          "powerline_symbol": "\ue0b0",
          "foreground": "#ffffff",
          "background": "#2e2824",
          "template": " {{ .FormattedMs }} ",
          "properties": { "threshold": 2000, "style": "round" }
        },
        {
          "type": "exit",
          "style": "diamond",
          "leading_diamond": "<transparent,background>\ue0b0</>",
          "trailing_diamond": "\ue0b4",
          "foreground": "#ffffff",
          "background": "#423b36",
          "background_templates": ["{{ if gt .Code 0 }}#ff7a7a{{ end }}"],
          "foreground_templates": ["{{ if gt .Code 0 }}#141210{{ end }}"],
          "template": " {{ if gt .Code 0 }}\uf00d {{ .Code }}{{ else }}\uf42e{{ end }} ",
          "properties": { "always_enabled": true }
        }
      ]
    }
  ]
}
```

### Font

Icons need a Nerd Font. The terminal already falls back to CaskaydiaCove NF and Cascadia Code NF (`FALLBACK` in
`Terminal.tsx`). When none of those is installed, the dialog's checkbox adds `oh-my-posh font install CascadiaCode`,
which provides CaskaydiaCove. Other Nerd Fonts, such as Meslo, must be chosen in Settings.

## Work

1. The plugin: `plugin.psd1`, `OhMyPosh.ps1`, `pwshCommander.omp.json`, `agent.md`.
2. Integration tests, `tests/int/ohmyposh.int.test.ts`, with fake `oh-my-posh` and `winget` programs on PATH, so
   CI needs neither: inert by default, install line, failed install, enable, switch, disable, reload, listing pool,
   and the wrapper (a fresh prompt after a silent `cd` and after a typed command).
3. `docs/plugins.md`, `docs/architecture/shipped-plugins.md`, `resources/plugins/README.md`, README.

## Checked after building

With the plugin and the real 33.4.4 in a bridge session: turning on and off, silent and typed `cd` (no stale prompt),
`$?` and exit codes, the duration, a theme switch, the `PWSHCMD_` values with streaming on, a new tab, the administrator
helper (no prompt there), and the end of the `serve` process.

Not checked with the real programs: the winget install and the font install. The integration test runs the install with
a stand-in for winget.

Decided: on by request. Asking once at first start would interrupt everyone who does not want a different prompt.
