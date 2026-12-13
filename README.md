<p align="center"><img src="resources/icon.png" width="96" alt=""></p>

# pwshCommander

A keyboard-first, two-panel file manager for Windows in the style of Total Commander, built around a real **PowerShell 7** session.

Two file panels sit on top and a live `pwsh` terminal sits below; the terminal takes the place of Total Commander's command line. Every action in the UI runs in that session as an ordinary command: copy, move, rename, delete, new folder, open, edit. Each one is echoed and kept in your history, so you can see, repeat and change it. Folder listings come from PowerShell too, so the panels browse any provider: the file system, but also `HKCU:`, `Cert:`, `Env:` and other PowerShell drives.

## Features

- **Total Commander keys** out of the box: F3–F8, Shift+F6, Ins/Space, Num+/Num-/Num*, Alt+F1/F2, Ctrl+R, Ctrl+U, Ctrl+Left/Right, Ctrl+Enter, Ctrl+P, Ctrl+F3…F6, Ctrl+D, Alt+F7 and more.
- **A real terminal**: full pwsh with PSReadLine, your `$PROFILE`, colours and progress. Printable keys typed in a panel go straight to the command line.
- **Your selection lives in the session** as variables you can use in any command:

  | Variable | Contains |
  | --- | --- |
  | `$sel`, `$selPaths` | the selected items (or the cursor item), and their full paths |
  | `$cur` | the item at the cursor |
  | `$other`, `$otherPaths` | the selection of the other panel |
  | `$source`, `$target` | this panel's folder and the other panel's folder |

  ```powershell
  Get-FileHash -LiteralPath $selPaths
  Copy-Item $selPaths -Destination $target
  ```
- **Keys, commands and menu in PowerShell**: every key binding, named command and right-click menu entry is defined in one editable script, `keys.ps1` (see below).
- **Toolbar** in the title bar for functions the F-key bar doesn't show: back/forward, find files, pack/unpack, swap panels, hotlist and more. It shows icons, icons and text, or text only (Settings, or right click the toolbar), and its buttons come from `keys.ps1` like everything else.
- **Item context menu** on right click or Shift+F10, with entries per file type. Shift+right-click, or Ctrl+Shift+F10, opens the Windows Explorer menu, and Alt+Enter shows Windows Properties.
- **Zip archives as folders**: Enter on a `.zip` opens it like a folder, sub folders included. Copy, move, delete, rename and new folder work into, out of and inside archives. **Alt+F5** packs the selection into a zip (it proposes a name in the other panel's folder), and **Alt+F6** unpacks the selected archives. Shift+Enter in either dialog runs it as a background job.
- **Media viewer**: F3 shows images (PNG, JPEG, GIF, WebP, AVIF, BMP, SVG, ICO, and HEIC/HEIF and TIFF through the Windows codecs), plays video (MP4, MOV, WebM, MKV) and audio (MP3, WAV, FLAC, OGG, M4A…), also from inside zip archives. PgUp/PgDn step to the previous/next file.
- **Syntax highlighting in the viewer**: F3 colors PowerShell, C#, TypeScript/JavaScript, JSON, XML/HTML, YAML, Markdown, Python and about twenty more languages, chosen by the file's extension.
- **Find files** (Alt+F7): a Total Commander-style dialog searches by name masks or regex, by text (whole word, case, regex, NOT containing), with a subfolder depth, and inside zip archives. It runs `Find-PcItem` in the terminal and shows the results in a result list; they are also kept in `$found`, ready for `$found | Copy-Item …`.
- **`Show-PcList`** shows any collection as an item list in a popup, with columns from its type's format data: `Show-PcList $found`, `Get-ChildItem -Recurse *.log | Show-PcList -Title Logs`, `Get-Process | Show-PcList`. Items with a path work as in a panel: Enter opens, F3 views, F4 edits, F5/F6 copy or move to the active panel's folder, F8 deletes, Ins/Space select, right click opens the Windows menu, and Ctrl+Enter goes to the item in the active panel. While it is open, `$sel`, `$selPaths` and `$cur` are its items.
- **PowerShell format view**: the table button in a panel's header shows its items as PowerShell formats them: the columns of their type's table view (`Get-FormatData`), such as Mode, LastWriteTime, Length and Name for files, Name and Property (the values) for registry keys, or Thumbprint and Subject for certificates. Click it again for the normal columns. Each panel keeps its view after a restart.
- **Quick filter and search**: Ctrl+S hides items that don't match a text or mask (`*.log;*.txt`). Alt+<letter> jumps to the first name starting with that text.
- **Run as administrator**: when an operation fails with "access denied" (for example in `C:\Program Files`), a dialog offers to retry it as administrator. The first retry shows one UAC prompt and starts a hidden elevated PowerShell for the session; the command is typed as `Invoke-PcAdmin { … }`, and its output, errors and progress appear in the terminal as usual. An "Admin" chip in the title bar shows while the helper runs; click it (or run `Stop-PcAdmin`) to end it.
- **Background jobs**: copy, move and delete can run as PowerShell jobs, with progress and cancel (Ctrl+J). Shift+Enter in the copy, move or delete dialog runs it as a job.
- **Progress bars** from `Write-Progress`, `Copy-Item`, `Invoke-WebRequest` and so on are drawn by the app.
- **Folder sizes** on Space, file icons, a command palette (Ctrl+Shift+P), a directory hotlist (Ctrl+D) and font settings (Ctrl+,).

## Requirements

- Windows
- [PowerShell 7](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows) (7.4 or later) with `pwsh` on `PATH`

## Install

Build the installer as described below. It is written to `dist/pwshCommander-Setup-<version>.exe`, and an unpacked app you can run without installing goes to `dist/win-unpacked/`. The builds are not code-signed, so Windows SmartScreen may warn on first start.

**Updates:** the app checks for a new version at start-up and every few hours, downloads it in the background, then shows **Update x · Restart** in the top bar. Restarting (or simply quitting) installs it. The About dialog shows the update status, and "Check for updates" in the command palette checks right away. Only the app's version is sent to the update server.

## Customise

The app keeps its settings in `%APPDATA%\pwshCommander\`:

| File | Purpose |
| --- | --- |
| `keys.ps1` | key bindings, named commands and the item menu. Created from the default on first start, after that it is yours. |
| `config.json` | hotlist, editor, start folders, hidden files, fonts, delete behaviour. The Settings dialog (Ctrl+,) edits the fonts, hidden files and "F8/Del deletes to Recycle Bin (Shift=directly)" (on by default; Shift+F8/Shift+Del always does the opposite). |
| `startup.ps1` | optional, dot-sourced into the session after the app has loaded. |

`keys.ps1` is plain PowerShell with a few commands:

```powershell
Set-PcKey F5 copy                                    # a built-in action
Set-PcKey Shift+F12 -Title 'Hash' {                  # or any PowerShell
    Get-FileHash -LiteralPath $selPaths
}
Add-PcCommand zip -Title 'Compress selection to archive.zip' {
    Compress-PcArchive -LiteralPath $selPaths -DestinationPath (Join-Path $target 'archive.zip')
}
Add-PcMenuItem 'Extract here' -Extension zip {       # right-click menu, only for .zip files
    Expand-PcArchive -LiteralPath $selPaths -DestinationPath $source
}
Add-PcMenuItem 'Calculate size' -Directory toggleSelectSize
Add-PcMenuItem -Separator
Add-PcToolbarItem 'Hash' -Icon check -After 'Find' { # a toolbar button (icon names: see the default file)
    Get-FileHash -LiteralPath $selPaths
}
Remove-PcToolbarItem 'Hotlist'
```

A scriptblock runs in the session as if you had typed it (`-Silent` runs it without echo). Functions you define in the file can be called from it. Run **"Edit key mappings"** and then **"Reload key mappings and menu"** from the command palette (Ctrl+Shift+P) to apply changes without restarting. A mistake on one line is reported with its line number, and the rest of the file still loads. The header of the [default file](resources/keys.ps1) lists every built-in action.

## Build from source

You need [Node.js](https://nodejs.org/) 26 or later, [pnpm](https://pnpm.io/) and the [.NET 8 SDK](https://dotnet.microsoft.com/download) (for the small C# bridge that is loaded into pwsh).

```powershell
pnpm install
pnpm dev          # run with hot reload
pnpm dist         # installer in dist/
pnpm dist:dir     # unpacked app only, in dist/win-unpacked/
```

Checks:

```powershell
pnpm typecheck
pnpm lint
pnpm test         # unit tests
pnpm test:int     # integration tests against a real pwsh
```

Stop a running pwshCommander before `pnpm bridge` / `pnpm dev`: the app's pwsh holds the bridge DLL open.

## How it works

- **Electron main process**: starts `pwsh` under ConPTY (node-pty) and runs a named-pipe server for it.
- **Renderer**: draws the panels (a virtualised list) and the terminal (xterm.js with WebGL). It turns keys into PowerShell commands.
- **Bridge**: a C# assembly loaded *inside* your pwsh session. It connects back to the pipe, lists folders on a background runspace pool so the prompt never blocks, and exposes the selection variables. Commands from the UI are injected through PSReadLine on the pipeline thread, exactly as if typed.

See [CLAUDE.md](CLAUDE.md) for the architecture in detail.

## License

[MIT](LICENSE) © 2026 zemires GmbH
