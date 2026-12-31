<p align="center"><img src="resources/icon.png" width="96" alt=""></p>

<h1 align="center">pwshCommander</h1>

<p align="center">
  <a href="https://github.com/zemires/zemires-pwshCommander/actions/workflows/ci.yml"><img src="https://github.com/zemires/zemires-pwshCommander/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/zemires/zemires-pwshCommander/actions/workflows/release.yml"><img src="https://github.com/zemires/zemires-pwshCommander/actions/workflows/release.yml/badge.svg" alt="Release"></a>
  <a href="https://github.com/zemires/zemires-pwshCommander/releases/latest"><img src="https://img.shields.io/badge/dynamic/yaml?url=https%3A%2F%2Fpublic.zemires.io%2FpwshCommander-releases%2Fwin-x64%2Flatest.yml&query=%24.version&prefix=v&label=version&color=00b6f1" alt="Version"></a>
</p>

<p align="center"><b>A new generation of file manager for Norton and Total Commander lovers.</b><br>
PowerShell first. Keyboard first. With an intelligent agent at your side.</p>

<p align="center">Free for personal use · <a href="COMMERCIAL.md">Business licence</a> for use at work</p>

---

Remember the speed of two blue panels and a function-key bar? pwshCommander brings that muscle memory into the modern Windows world, and puts a **real PowerShell 7 session** right at its heart.

Two panels on top, a live `pwsh` terminal below. Every click and every key in the UI becomes an ordinary PowerShell command: copy, move, rename, delete, pack, open. You see it echoed, it lands in your history, and you can repeat it, tweak it or script it. No hidden magic, no second-class command line: **the file manager *is* your shell.**

And because the panels are driven by PowerShell, they browse anything PowerShell can: your disks, archives (zip, 7z, RAR, tar…), network shares, but also the registry (`HKCU:`), certificates (`Cert:`), environment variables (`Env:`) and every other PowerShell drive.

Need a hand? Open the **built-in AI agent**. It sees your panels, your selection and your terminal, explains the error you just hit, finds files, and writes PowerShell for you, which runs only after you have read and approved it. Bring your own model: OpenAI, Azure OpenAI, Anthropic, Ollama, any OpenAI-compatible endpoint, or your GitHub Copilot subscription.

### Why pwshCommander?

- ⌨️ **Your fingers already know it.** Total Commander's default keys work from the first second: F3–F8, Ins, Num+, Alt+F7, Ctrl+U and the rest.
- 🐚 **PowerShell first, not bolted on.** Every action is a command you can see, learn from and reuse. Your selection is live in the session as `$sel`, `$selPaths`, `$target`…
- 🤖 **An agent that works *with* you.** It reads, explains and proposes; you stay in control of every change.
- ⚡ **Fast.** Listings run on a background runspace pool, so the prompt never blocks, and the panels are a virtualized list that stays smooth with huge folders.
- 🛠️ **Yours to shape.** Keys, menus, toolbar and commands are a single PowerShell script you edit.

## Features

### Classic two-panel power

- **Total Commander keys** out of the box: F3–F8, Shift+F6, Ins/Space, Num+/Num-/Num*, Alt+F1/F2, Ctrl+R, Ctrl+U, Ctrl+Left/Right, Ctrl+Enter, Ctrl+P, Ctrl+F3…F6, Ctrl+D, Alt+F7 and more.
- **Folder history** per panel, like a browser: Alt+Left/Right go back and forward, Alt+Down lists recent folders. It survives a restart.
- **Quick filter and search**: Ctrl+S hides items that don't match a text or mask (`*.log;*.txt`). Alt+<letter> jumps to the first name starting with that text.
- **Drag and drop** with Explorer in both directions, and **Ctrl+C / Ctrl+X / Ctrl+V** exchange files with Explorer's clipboard. Ctrl+Shift+C copies the full paths as text.
- **Overwrite questions** done right: Overwrite, Skip, Overwrite all, Skip all, with sizes and dates side by side; also for background jobs and archives.
- **Folder sizes** on Space, file icons, a command palette (Ctrl+Shift+P), a directory hotlist (Ctrl+D) and font settings (Ctrl+,).
- **Four views per panel**, one click in the panel header: the classic list, the PowerShell format view, a **gallery** of thumbnails (Ctrl+Shift+F1; Ctrl+wheel sizes them from 48 to 512 px) and a **disk usage** view (Ctrl+Shift+F2) that counts a folder tree in the background and sorts it by size on disk, with bars and percentages.
- **Your columns**: drag a header's edge to resize a column (double click fits it), drag the header to move it, right click to show and hide columns; or do it all with the keyboard in "Columns…" (command palette). Each kind of location keeps its own, also in the PowerShell format view and in `Show-PcList`, and dragging the bar between the panels resizes those (double click: 50:50).
- **Drive space at a glance**: free and total size and a usage bar in each panel header. Type a drive's name in the drive menu (Alt+F1/F2) to jump to it.
- **File colours**: colour names by pattern, attributes, size or age (`Set-PcColor *.log orange -OlderThan 30d`, or Settings → File colours), and pick the colour of the selection.
- **Multi-rename** (Ctrl+M): Total Commander-style masks (`[N]`, `[E]`, `[C]` counters, dates, case), search and replace with regex, a live preview, and `Undo-PcRename`.
- **Compare and synchronize folders** (Shift+F2): by date, size or content, one way or both, with a list where you set each file's direction before syncing.
- **Shortcuts and drops**: Enter on a `.lnk` to a folder opens the folder in the panel, and attachments dragged from Outlook (classic and new) land as files.

### PowerShell at the core

- **A real terminal**: full pwsh with PSReadLine, your `$PROFILE`, colours and progress. Printable keys typed in a panel go straight to the command line, and panel keys PSReadLine has no use for work from the terminal: Ctrl+Up/Down move the panel's cursor, Ctrl+Tab cycles terminal → left → right panel, and Alt+F1/F2, Ctrl+D, Alt+Left/Right, Ctrl+P and the sort keys act on the active panel (`Set-PcKey … -InTerminal`).
- **Several sessions** as terminal tabs (Ctrl+N), each with its own location and history.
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
- **`Select-PcItem`** sets a panel's selection from the pipeline: `Get-ChildItem | ? Length -gt 100MB | Select-PcItem`.
- **`Show-PcList`** shows any collection as an item list in a popup, with columns from its type's format data: `Show-PcList $found`, `Get-ChildItem -Recurse *.log | Show-PcList -Title Logs`, `Get-Process | Show-PcList`. Items with a path work as in a panel: Enter opens, F3 views, F4 edits, F5/F6 copy or move to the active panel's folder, F8 deletes, Ins/Space select, right click opens the Windows menu, and Ctrl+Enter goes to the item in the active panel. While it is open, `$sel`, `$selPaths` and `$cur` are its items.
- **PowerShell format view**: the table button in a panel's header shows its items as PowerShell formats them: the columns of their type's table view (`Get-FormatData`), such as Mode, LastWriteTime, Length and Name for files, Name and Property (the values) for registry keys, or Thumbprint and Subject for certificates. Click it again for the normal columns. Each panel keeps its view after a restart.
- **Every provider**: the registry, certificates, environment, and a **Network** drive that lists computers and shares like Explorer's Network folder (WSL distributions included).
- **Run as administrator**: when an operation fails with "access denied" (for example in `C:\Program Files`), a dialog offers to retry it as administrator. The first retry shows one UAC prompt and starts a hidden elevated PowerShell for the session; the command is typed as `Invoke-PcAdmin { … }`, and its output, errors and progress appear in the terminal as usual. A shield in the title bar shows while the helper runs; click it (or run `Stop-PcAdmin`) to end it.
- **Background jobs**: copy, move, delete, pack and unpack can run as PowerShell jobs, with progress and cancel (Ctrl+J). Shift+Enter in their dialogs runs them as a job.
- **Progress bars** from `Write-Progress`, `Copy-Item`, `Invoke-WebRequest` and so on are drawn by the app.

### Intelligent agent

- **A chat pane** next to or below the terminal (Ctrl+Shift+A) that knows where you are: the active folder, your selection, the terminal's recent output and the last error.
- **"Explain the last error"** (Ctrl+Shift+E, or the ✗ Ask agent chip after a failed command) tells you what went wrong and how to fix it.
- **Looks before it acts**: it lists folders, reads files, measures sizes, searches with `Find-PcItem`, reads `Get-Help` and navigates the panels on its own.
- **You approve every change**: copy, move, rename, delete and scripts are shown as a card with the exact PowerShell command, checked by the parser (and PSScriptAnalyzer when installed) and tagged with risk hints. Run it, edit it, run it as a job, or dismiss it.
- **A growing script library**: useful scripts are saved as `.ps1` files with a description, and the agent reuses them later.
- **Explain…** (Ctrl+Shift+F3): what is this file, folder or archive? A dialog gathers the facts first (type, signature, encoding, Office content, CSV columns, log errors, code structure, photo EXIF, a folder's tree) and the model explains them; a code repository also lists its key commands (open in Visual Studio, VS Code, Android Studio or a JetBrains IDE; setup, build, run and test for .NET, C++, Node.js, Python, Go, Rust, Java, Kotlin and more; Aspire, Docker Compose, Terraform; the README's), each a click and a confirmation away; several files get a summary on top. Secrets are never sent, results are cached, and "Ask more" carries it into the chat. Plugins add describers for their own file types.
- **Prompts on keys, menus and toolbar**: `Set-PcKey F12 -Prompt 'Summarize the selected files'` puts your favourite questions one key away.
- **Bring your own model**: OpenAI, Azure OpenAI, Anthropic, Ollama, or any OpenAI-compatible endpoint, with keys encrypted with Windows DPAPI that never reach the UI. Or sign in with **GitHub Copilot** and use your subscription's models.

### View, find and archive

- **Archives as folders**: Enter on a `.zip`, `.7z`, `.rar`, `.tar`, `.tar.gz`, `.tar.bz2`, `.tar.xz`, `.tar.zst` or a single `.gz`/`.bz2`/`.xz`/`.zst` opens it like a folder, and **Ctrl+PgDn** opens any file that is an archive inside, such as a `.docx` or `.jar`. Copy, move, delete, rename and new folder work into, out of and inside zip and tar archives (not `.tar.xz`); 7z and RAR archives, and those opened with Ctrl+PgDn, are read-only. **Alt+F5** packs the selection into a new zip, 7z or tar archive, by the extension you type (it proposes a zip in the other panel's folder), and **Alt+F6** unpacks the selected archives, into a subfolder named after the archive if you like. Shift+Enter in either dialog runs it as a background job.
- **Media viewer**: F3 shows images (PNG, JPEG, GIF, WebP, AVIF, BMP, SVG, ICO, and HEIC/HEIF, TIFF and JPEG XL through the Windows codecs), **camera raws** (RAF, DNG, NEF, CR2/CR3, ARW, ORF, RW2 and more: the embedded preview at once, full resolution with F), plays video (MP4, MOV, WebM, MKV) and audio (MP3, WAV, FLAC, OGG, M4A…), also from inside archives and cloud storage. **I** shows the photo's info: camera, lens, exposure, film simulation, colour profile and location. PgUp/PgDn step to the previous/next file.
- **Documents in the viewer**: PDFs, Markdown rendered (with **Mermaid diagrams**, local images, and links to anchors and other Markdown files), CSV/TSV as a table, and fonts as a sample sheet; R switches to the source. Ctrl+wheel zooms everything.
- **Hex view** (3, or Ctrl+Q): any file, however large, with go to offset, the values under the cursor and search for bytes or text.
- **Syntax highlighting in the viewer**: F3 colors PowerShell, C#, TypeScript/JavaScript, JSON, XML/HTML, YAML, Markdown, Python and about twenty more languages, chosen by the file's extension. Ctrl+F searches inside the text.
- **F3 on a folder** shows its pictures as a gallery, and Alt+F3 opens any view in its own window. The item menu ("⋯", Shift+F10) works inside the viewer too.
- **Go to file** (Ctrl+G): type a few letters of a name or path and get the file of the repository you are in, with its content beside the list. `/text` finds text inside the files and opens viewer and editor at the line, `@name` finds where a function, class or type is defined (TypeScript, C#, Rust, Python and others, not PowerShell), `name:120` opens a file at a line. With nothing typed it shows the files you opened recently and those changed in git. The index is kept in memory and follows changes; other folders are indexed after a question. `Start-PcFileIndex`, `Get-PcFileIndex` and `Stop-PcFileIndex` control it from the terminal.
- **Find files** (Alt+F7): a Total Commander-style dialog searches by name masks or regex, by text (whole word, case, regex, NOT containing), with a subfolder depth, and inside archives. It runs `Find-PcItem` in the terminal and shows the results in a result list; they are also kept in `$found`, ready for `$found | Copy-Item …`.

### Make it yours

- **Keys, commands and menu in PowerShell**: every key binding, named command, right-click menu entry and toolbar button is defined in one editable script, `keys.ps1` (see [Customise](#customise)).
- **Toolbar** in the title bar for functions the F-key bar doesn't show: back/forward, find files, pack/unpack, swap panels, hotlist and more. It shows icons, icons and text, or text only (Settings, or right click the toolbar).
- **Item context menu** on right click or Shift+F10, with entries per file type. Shift+right-click, or Ctrl+Shift+F10, opens the Windows Explorer menu, and Alt+Enter shows Windows Properties. Right click on a panel's path opens the same menus for the folder it shows.
- **Automatic updates**: a new version is announced, and installed when you say so.

## Requirements

- Windows 10 or 11 (64-bit), with the Microsoft Edge WebView2 Runtime, which is part of Windows 11. Where it is missing, the installer downloads it.
- [PowerShell 7](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows) (7.4.6 or later) with `pwsh` on `PATH`. The installer checks for it and, if it is missing, links to the download (or `winget install --id Microsoft.PowerShell --source winget`).

## Install

With [winget](https://learn.microsoft.com/windows/package-manager/winget/) (installs PowerShell 7 too, if it is missing):

```powershell
winget install --id zemires.pwshCommander --source winget
```

Or download the latest installer, `pwshCommander-Setup-<version>.exe`, from the [releases page](https://github.com/zemires/zemires-pwshCommander/releases/latest). A zip of the unpacked app is there too, to run it without installing. To build it yourself, see [Build from source](#build-from-source).

Release builds are code-signed by zemires GmbH (Azure Artifact Signing), and every update is also signed with the release key: the app installs an update only when that signature checks out. Builds you make yourself are unsigned.

At its first start the app shows a short **introduction** in the terminal: the features, the main keys and the plugins. It asks for the colour mode (system, light or dark) and whether to turn on the Oh My Posh prompt, and tells how to set up the agent. `Show-PcIntro`, or "Introduction" in the command palette, shows it again.

**Updates:** the app checks for a new version at start-up and every few hours and asks you: **Download and install**, **Skip this version** or **Later**. Once downloaded, the app restarts into the new version (it asks first while a command runs). The About dialog shows the update status, and "Check for updates" in the command palette checks right away. Only the app's version and platform are sent to the update server.

## Customise

The app keeps its settings in `%APPDATA%\pwshCommander\`:

| File | Purpose |
| --- | --- |
| `keys.ps1` | your key bindings, named commands, item menu and toolbar. It holds only your changes; the shipped defaults load first and stay up to date. |
| `agent.md` | optional, your own instructions for the agent (Settings → Agent). |
| `config.json` | log level (`logLevel`), hotlist, editor, start folders, hidden files, fonts, colour mode (`appTheme`: `system`, `light` or `dark`), delete behaviour. The Settings dialog (Ctrl+,) edits the fonts, colour mode, hidden files, the F4 editor and "F8/Del deletes to Recycle Bin (Shift=directly)" (on by default; Shift+F8/Shift+Del always does the opposite). |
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

### Plugins

pwshCommander ships with these plugins, all on by default (Settings → Plugins turns each off):

| Plugin | What it adds |
| --- | --- |
| **Azure** | Azure Blob Storage as the `Az:` drive (see below). |
| **S3** | Amazon S3 as the `S3:` drive (see below). |
| **SFTP** | Folders on SSH servers as the `SFTP:` drive: view, edit, copy, move, rename and delete, and an SSH terminal in the folder (see below). |
| **Media** | Convert, resize and reduce images, video and audio (JPEG, PNG, HEIC, WebP, AVIF, MP4, WebM, GIF animations…), with dialogs and a live preview of names and sizes, named presets, target sizes, "replace originals" (to the Recycle Bin), rotate/flip, remove metadata, extract audio and contact sheets (Ctrl+Shift+M or the item menu). Resolution, Duration, Codec and FPS columns in media folders. Video and audio need [ffmpeg](https://ffmpeg.org/) ("Install ffmpeg (winget)" in the command palette). |
| **Git** | A Git status column and colours, the branch with ahead/behind as the folder's status, and stage, unstage, discard, diff, log, blame and commit from the item menu; Ctrl+Shift+G lists every change. |
| **Containers** | Docker or Podman as the `Container:` drive: containers, images, volumes and networks; logs, a shell, pull and prune. |
| **Processes** | Running processes as a tree, the `Proc:` drive, refreshed live with CPU %, user and path; F8 ends a process or its tree. |
| **Services** | Windows services as the `Svc:` drive: start, stop, restart (with dependents) and the startup type, as administrator when needed. |
| **Ports** | Network ports as the `Ports:` drive: which process listens on a port, its connections and UDP sockets, refreshed live; F8 kills the process, Alt+Enter goes to it in `Proc:`. |
| **Cloud drives** | OneDrive, Dropbox, Google Drive and other sync folders as drives, with a column for online-only files and "Always keep on this device" / "Free up space". |
| **Checksums** | Create and verify `.sha256`/`.md5`/… files, and compare two files by checksum. |
| **Repository** | Explain (Ctrl+Shift+F3) on a code repository lists its commands to open, set up, build, run and test it, each started in the terminal after you confirm. |
| **Multi-rename**, **Dir sync**, **Disk usage** | The Ctrl+M, Shift+F2 and Ctrl+Shift+F2 features above. |
| **ShellExtensions** | Open the selection elsewhere (see below). |
| **OhMyPosh** | The terminal's prompt with [Oh My Posh](https://ohmyposh.dev) and a pwshCommander theme: folder, Git, .NET version, duration and exit code. Off until you run "Oh My Posh prompt…" from the command palette, which offers to install Oh My Posh with winget. |

The **Azure** plugin browses Azure Blob Storage as the `Az:` drive (tenant, subscription, storage account, container, blob): view, copy, move and delete between disk and Azure like ordinary files. It uses your existing `Connect-AzAccount` or `az login` sign-in; the command palette's "Sign in to Azure…" starts one in the terminal.

It also opens storage accounts and containers without that sign-in: **F7** at `Az:\` saves a connection from a SAS URL, a connection string or a public container's URL (kept in Windows Credential Manager), shown as `Az:\#<name>`. A running [Azurite](https://learn.microsoft.com/azure/storage/common/storage-use-azurite) appears as `Az:\#emulator` by itself. See [docs/plugins.md](docs/plugins.md#shipped-azure).

The **S3** plugin browses Amazon S3 as the `S3:` drive (AWS profile, bucket, folders, objects) in the same way. It uses the profiles and sign-ins of your AWS shared config (`~/.aws/config` and `credentials`: access keys, IAM Identity Center, `aws login`, `credential_process`, roles), with the AWS CLI v2 as fallback, and never writes those files; "Sign in to AWS…" runs the right `aws` command in the terminal. A bucket your role may open but not list (no `s3:ListAllMyBuckets`) opens by path, `cd S3:\<profile>\<bucket>`, and is remembered. "Copy presigned URL…" shares an object for up to 7 days.

The **SFTP** plugin browses SSH servers as the `SFTP:` drive (host, then the server's folders): view files, copy and move them to, from and between servers, make folders, rename and delete. **F4** edits a file in your editor and sends each save back; "Open SSH terminal" opens a tab with `ssh` in the folder. Its hosts are those of your `~/.ssh/config` (never written) and the ones you add with **F7** at `SFTP:\` or open by path, `cd SFTP:\me@web01`. It signs in with your SSH agent, your key files or a password; "Connect to SFTP host…" asks for what is missing in the terminal, and saves a password (in Windows Credential Manager) only when you say so. Host keys are checked against `known_hosts`: a new one is shown to you first, a changed one is refused. See [docs/plugins.md](docs/plugins.md#shipped-sftp).

The **ShellExtensions** plugin opens the selection elsewhere: **Ctrl+T** a new terminal window in the selected folders (Windows Terminal if installed), **Ctrl+E** Windows Explorer, and, when Visual Studio Code is installed, "Open in VS Code" for files and folders (context menu and command palette). `Open-InTerminal`, `Open-InExplorer` and `Open-InVSCode` work in the terminal too.

A plugin packages keys, commands, menu entries, toolbar buttons, drives (`Register-PcDrive`: a folder tree listed by PowerShell, shown in the panels), dialogs (`Show-PcDialog`: a form with a live preview whose OK types a command), columns, folder infos, colour rules, describers for Explain and instructions for the agent, with the PowerShell behind them, as a folder in `%APPDATA%\pwshCommander\plugins\` (command palette → "Open plugins folder"). Settings → Plugins turns each one on or off. `Test-PcPlugin <folder>` checks one before you share it. Your coding agent (Claude Code, Codex, GitHub Copilot, Gemini CLI) can write one for you: **Install plugin skill for AI agents…** in the command palette or Settings → Plugins teaches it how. [docs/plugins.md](docs/plugins.md) explains how to write and share one, with the API reference (ApiVersion 1) and complete samples ([Hashes](docs/plugin-sample/Hashes), [Bookmarks](docs/plugin-sample/Bookmarks), [Renamer](docs/plugin-sample/Renamer), [Duplicates](docs/plugin-sample/Duplicates), [LogTail](docs/plugin-sample/LogTail), [GitStatus](docs/plugin-sample/GitStatus), [Describers](docs/plugin-sample/Describers)). Apart from Azure, S3 and SFTP, the shipped plugins in [resources/plugins](resources/plugins) are plain PowerShell scripts too, good to learn from.

## Build from source

You need [Node.js](https://nodejs.org/) 26 or later, [pnpm](https://pnpm.io/), [Rust](https://rustup.rs/) (stable, MSVC toolchain, with the Visual Studio C++ build tools) and the [.NET 8 SDK](https://dotnet.microsoft.com/download) (for the small C# bridge that is loaded into pwsh).

```powershell
pnpm install
pnpm dev          # run with hot reload
pnpm build        # app and installer in src-tauri/target/release (bundle/nsis/ for the installer)
```

Checks:

```powershell
pnpm typecheck
pnpm lint
pnpm test         # unit tests
pnpm test:int     # integration tests against a real pwsh
cargo test --manifest-path src-tauri/Cargo.toml
```

Stop a running pwshCommander before `pnpm bridge` / `pnpm dev`: the app's pwsh holds the bridge DLL open.

## How it works

- **App** (Rust, [Tauri](https://tauri.app/), in `src-tauri`): starts `pwsh` under ConPTY and runs a named-pipe server for it; keeps the settings, API keys and updates; shows the window with WebView2.
- **Page** (TypeScript and React, in `src/renderer`): draws the panels (a virtualised list) and the terminal (xterm.js with WebGL). It turns keys into PowerShell commands.
- **Bridge**: a C# assembly loaded *inside* your pwsh session. It connects back to the pipe, lists folders on a background runspace pool so the prompt never blocks, and exposes the selection variables. Commands from the UI are injected through PSReadLine on the pipeline thread, exactly as if typed.

See [CLAUDE.md](CLAUDE.md) for the architecture, and [docs/architecture/](docs/architecture/) for each area in detail.

## License

pwshCommander is **source-available**, not open source.

- **Free for personal use** under the [PolyForm Noncommercial License 1.0.0](LICENSE): at home, for hobby projects, study, education and non-profits.
- **Use at work needs a business licence**: CHF 49 per user, one-time, or a site licence. Companies may evaluate it for 30 days. See [COMMERCIAL.md](COMMERCIAL.md).

The sample plugins ([docs/plugin-sample](docs/plugin-sample)) and the agent skill for writing plugins ([skills](skills)) are the exception: they are under [MIT-0](docs/plugin-sample/LICENSE), so you can build your own plugins from them and share or sell those.

Contributions are welcome under a CLA, see [CONTRIBUTING.md](CONTRIBUTING.md).

pwshCommander ships third-party open-source software under its own licenses: see [THIRD_PARTY_NOTICES.txt](resources/THIRD_PARTY_NOTICES.txt), which the About dialog opens.

© 2026 zemires GmbH
