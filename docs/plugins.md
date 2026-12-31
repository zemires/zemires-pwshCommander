# Writing pwshCommander plugins

A plugin adds keys, commands, context menu entries, toolbar buttons, drives, dialogs, list actions, terminal tabs and panel columns to pwshCommander, together with
the PowerShell functions behind them. It is a folder holding a manifest and a PowerShell script, so writing one only
takes PowerShell.

- [Quick start](#quick-start)
- [The plugin folder](#the-plugin-folder)
- [How a plugin is loaded](#how-a-plugin-is-loaded)
- [API reference (ApiVersion 1)](#api-reference-apiversion-1)
- [Sample: the Hashes plugin](#sample-the-hashes-plugin)
- [Sample: the Bookmarks drive](#sample-the-bookmarks-drive)
- [Sample: the Renamer dialog](#sample-the-renamer-dialog)
- [Sample: the Duplicates list](#sample-the-duplicates-list)
- [Sample: the LogTail tab](#sample-the-logtail-tab)
- [Sample: the GitStatus column](#sample-the-gitstatus-column)
- [Problems and troubleshooting](#problems-and-troubleshooting)
- [Security](#security)
- [Sharing a plugin](#sharing-a-plugin)
- [ApiVersion 1](#apiversion-1)

## Quick start

1. Open the plugins folder: command palette (Ctrl+Shift+P) → **Open plugins folder**. It is
   `%APPDATA%\pwshCommander\plugins\`.
2. Create a folder `Hello` there with two files.

   `plugin.psd1`:

   ```powershell
   @{
       Name        = 'Hello'
       Version     = '1.0.0'
       Description = 'Says hello to the selected files.'
       Author      = 'you'
       ApiVersion  = '1.0'
       EntryScript = 'Hello.ps1'
   }
   ```

   `Hello.ps1`:

   ```powershell
   function Get-PcHello([string[]]$Path) {
       foreach ($p in $Path) { "Hello, $(Split-Path -Leaf $p)!" }
   }

   Add-PcCommand hello-selection -Title 'Hello: greet the selection' { Get-PcHello $selPaths }
   Set-PcKey Ctrl+Shift+G hello-selection
   ```

3. Command palette → **Reload plugins**. Select some files and press Ctrl+Shift+G: the command is typed into
   the terminal and runs there.
4. **Settings → Plugins** lists the plugin. Untick it and save to turn it off.

## The plugin folder

```
%APPDATA%\pwshCommander\plugins\
└── Hashes\
    ├── plugin.psd1        the manifest
    ├── Hashes.ps1         the entry script
    ├── agent.md           what the agent should know: commands and how to use them (optional, API 1.15)
    └── settings.psd1      anything else the plugin needs (optional)
```

### Where plugins are found

| Folder | What it holds |
| --- | --- |
| `%APPDATA%\pwshCommander\plugins\` | Your plugins. |
| `plugins\` in the app's folder | Plugins shipped with the app. Every update replaces them. |

A plugin of yours with the same `Name` as a shipped one replaces it. The shipped one stays off even while your
copy is disabled or broken, so you can always tell which one runs. Settings → Plugins shows both rows.

### The manifest: `plugin.psd1`

A PowerShell data file (`@{ … }`). It is read without running anything, so it may only hold constant values.

| Key | Required | Meaning |
| --- | --- | --- |
| `Name` | yes | The plugin's identity: letters, digits, `.`, `_` and `-`. Compared without case. Used by `disabledPlugins` and for overriding. |
| `Version` | no | Shown in Settings. Any text; use `major.minor.patch`. |
| `Description` | no | Shown in Settings. |
| `Author` | no | Shown in Settings. |
| `ApiVersion` | yes | The plugin API it was written for, such as `'1.0'`. The major number must match the app's (1). |
| `MinAppVersion` | no | The oldest pwshCommander it runs on, such as `'0.8.0'`. Development builds (`0.0.0-…`) skip this check. |
| `EntryScript` | yes | The script to load, relative to the folder. |
| `Assemblies` | no | .NET assemblies to load first, relative to the folder: `Assemblies = @('lib\Tool.dll')`. |
| `Modules` | no | Binary PowerShell modules (API 1.2), relative to the folder: `Modules = @('lib\My.Provider.dll')`. Imported with `Import-Module -Global` before the entry script: providers and cmdlets. |

## How a plugin is loaded

Plugins load when a session starts and again on **Reload plugins** or **Reload key mappings**, after the
default keys.ps1 and your own keys.ps1. Saving a changed Enabled box in Settings → Plugins reloads them too. A
terminal tab in the background reloads when you switch to it.

### Statement by statement

The entry script runs one top-level statement at a time. A statement that fails is reported with its file and
line, and the rest still loads, for example `plugin Hashes (Hashes.ps1): … (line 12)`.

Two consequences:

- `$PSScriptRoot` and `$PSCommandPath` are empty. Use `$PcPlugin.Dir` instead (see below).
- `return` at the top level ends only its own statement, not the file. Put guards inside functions.

A file whose top level holds `exit`, or `break`/`continue` outside a loop, is refused whole, with its line
number, because it would end pwsh or the loader. Inside functions and script blocks they are fine.

### Scope

Each plugin's entry script runs in a scope of its own:

| What the script creates | Where it ends up |
| --- | --- |
| Functions | The session's global scope. Keys, menu entries, other commands and the user can call them. |
| Aliases (`Set-Alias`), PSDrives (`New-PSDrive`) | Global too. A drive the plugin creates again on a reload with another root or description replaces its earlier one; one no plugin creates any more (the plugin turned off, its folder gone) is removed. A drive of that name the user made is left alone. |
| Plain variables (`$x = …`) | Private to the file, gone after loading. They never overwrite the user's variables. |
| `$script:x`, `$global:x` | Kept. The session's global scope is shared by all plugins, so prefix names with the plugin's name: `$script:HashesAlgorithm`. |

### `$PcPlugin`

While its entry script loads, `$PcPlugin` describes the plugin: `Name`, `Version`, `Description`, `Author`,
`Dir` (its folder), `EntryScript`, `Assemblies`, `Modules`, `Source` (`shipped` or `user`). It is removed afterwards, so copy
what functions need later:

```powershell
$script:HashesDir = $PcPlugin.Dir
```

### Three places, many times

So that listings, the administrator helper and the session all know a plugin, its entry script runs:

- in the main session (the terminal);
- in every runspace of the background pool that lists folders, and again whenever plugins change (listings wait
  for the new pool, so none runs with the plugins as they were);
- in the administrator helper (`Invoke-PcAdmin`), elevated, when it starts.

Therefore:

- **Keep the top level to definitions.** Write functions, read settings, call `Add-Pc…`/`Set-PcKey`. Do not write
  files, start processes, prompt, or produce output while loading. Do that in functions that commands call.
- **Do not rely on the user's session.** The listing pool and the administrator helper have no profile, aliases,
  PSDrives or variables of the user's, and no `$sel`.
- Plugin commands run in the main session, where all of this is available.

### Assemblies

`Assemblies` are loaded with `Add-Type` before the entry script. A failure is reported and skips the plugin. .NET
cannot unload an assembly, so replacing a DLL takes effect in a new session (a new terminal tab or a restart).
`Add-Type` registers no provider or cmdlet: a DLL that holds a `[CmdletProvider]` or cmdlets goes in `Modules`.

### Modules

Added in API 1.2: a plugin that uses it sets `ApiVersion = '1.2'` and `MinAppVersion` to the first app that has it.

`Modules` are binary PowerShell modules (a DLL with cmdlets or a `NavigationCmdletProvider`), imported with
`Import-Module -Global` after the assemblies and before the entry script, in the same three places as the entry
script (the terminal session, every listing runspace, the administrator helper). So a provider's drives, such as
`Mem:`, list in the panels and work in the terminal.

- A module that is missing makes the plugin `skipped` (`Module <name> not found.`); one that fails to import is
  reported with its file name and skips the plugin. A module with a Mark of the Web is refused like any plugin file
  (`Unblock-File`).
- A drive the provider creates by itself (`InitializeDefaultDrives`) is removed when the plugin is disabled or gone
  after a reload, and the module is unloaded, so enabling it again creates the drive afresh.
- .NET cannot unload the assembly itself: a rebuilt DLL takes effect in a new session, as for `Assemblies`.
- `Test-PcPlugin` lists the providers a plugin's modules bring in `Providers`.
- The drives of a provider a loaded plugin's `Modules` bring are in the drive menu (Alt+F1/F2), and a folder of it
  that lists no items but has errors fails with the first error (shown in the panel) instead of looking empty. This
  needs the `Modules` entry to name the DLL itself, not a `.psd1` that wraps it.

## API reference (ApiVersion 1)

### Keys, commands, menu and toolbar

These are the functions keys.ps1 uses, and plugins use them in the same way. Later calls win:
`Set-PcKey` on a chord that is already bound replaces that binding, and an `Add-Pc…` with an existing name or
title replaces that entry in place. The user's keys.ps1 loads before plugins, so a plugin can override the user's
bindings. Use chords that are free in the default keys.

#### Bindings

The second argument of `Set-PcKey`, `Add-PcMenuItem` and `Add-PcToolbarItem` says what happens:

| Value | Meaning |
| --- | --- |
| `'copy'` | A UI action id (list below). |
| `'hashes-show'` | A command from `Add-PcCommand` or `Add-PcPrompt`. |
| `{ PowerShell }` | Sent as text and run in the session when used: typed in the terminal and kept in its history. `-Silent` runs it without typing it. `-Terminal` moves the focus to the terminal while it runs. |
| `-Prompt 'text' [-Edit]` | Asks the agent. It sees the selection and the panels. `-Edit` puts the text in the agent's input to finish instead of sending it. |

#### Functions

```
Set-PcKey [-Chord] <string> [[-Do] <action|command|scriptblock>] [-Prompt <string>] [-Edit] [-Title <string>] [-Silent] [-Terminal] [-InTerminal] [-Provider <string[]>] [-Path <string[]>]
Remove-PcKey [-Chord] <string[]> [-Provider <string[]>] [-Path <string[]>]
Add-PcCommand [-Name] <string> [-Script] <scriptblock> [-Title <string>] [-Silent] [-Terminal] [-Provider <string[]>] [-Path <string[]>]
Add-PcPrompt [-Name] <string> [-Prompt] <string> [-Title <string>] [-Edit] [-Provider <string[]>] [-Path <string[]>]
Remove-PcCommand [-Name] <string[]> [-Provider <string[]>] [-Path <string[]>]
Add-PcMenuItem [[-Title] <string>] [[-Do] <…>] [-Extension <string[]>] [-File] [-Directory] [-Separator] [-Prompt <string>] [-Edit] [-Silent] [-Terminal] [-Before <title>] [-After <title>] [-Menu <string>] [-Provider <string[]>] [-Path <string[]>]
Remove-PcMenuItem [[-Title] <string[]>] [-Menu <string>] [-Provider <string[]>] [-Path <string[]>]
Add-PcToolbarItem [[-Title] <string>] [[-Do] <…>] [-Icon <string>] [-Tooltip <string>] [-Separator] [-Prompt <string>] [-Edit] [-Silent] [-Terminal] [-Before <title>] [-After <title>]
Remove-PcToolbarItem [-Title] <string[]>
Add-PcHotlistItem [-Title] <string> [[-Path] <string>] [-Items <scriptblock>] [-Icon <string>] [-Before <title>] [-After <title>]
Remove-PcHotlistItem [-Title] <string[]>
Set-PcColor [[-Pattern] <string[]>] [[-Color] <string>] [-Bold] [-Italic] [-Dim] [-Strike] [-NoBold] [-NoItalic] [-NoDim] [-NoStrike] [-Directory] [-File] [-Attribute <string[]>] [-LargerThan <long>] [-SmallerThan <long>] [-OlderThan <age>] [-NewerThan <age>] [-Provider <string[]>] [-Path <string[]>] [-Tag <string[]>]
Remove-PcColor [[-Pattern] <string[]>] [-Directory] [-File] [-Attribute <string[]>] [-Provider <string[]>] [-Path <string[]>] [-Tag <string[]>]
Clear-PcKeys [-Keys] [-Commands] [-Menu] [-Toolbar] [-Hotlist] [-Colors]
```

- **Commands** are listed in the command palette by their `-Title`, or else their name.
- **Chords** are written as `F5`, `Shift+F12`, `Ctrl+Q`, `Alt+X`, `Ctrl+Shift+H`, `Num+`, `Ctrl+\`, with letters
  in upper case. `Ctrl+Alt+…` is AltGr on many keyboards; avoid it.
- **Set-PcKey `-Title`** labels the key in the F-key bar.
- **Set-PcKey `-InTerminal`** makes the key work while the terminal (or the agent's input) has focus too: it acts
  on the active panel and never reaches PSReadLine. Use it for chords PSReadLine leaves unbound
  (`Get-PSReadLineKeyHandler -Bound` lists the bound ones). The default keys.ps1 marks, among others, Ctrl+Tab
  (focus terminal → left → right panel → agent), Ctrl+Up/Down, Alt+Left/Right/Down, Alt+F1/F2, Ctrl+D, Ctrl+U, Ctrl+P
  and Ctrl+F3…F6. A later `Set-PcKey` of the chord without the switch gives it back to PSReadLine. Keys bound to
  `toggleTerminal`, `toggleAgent`, `agentExplainError`, `newSession`, `closeSession`, `nextSession` and
  `prevSession` work in the terminal anyway. Keys that type on the command line (`nameToCmd`, `pathToCmd`,
  `dirToCmd`) are not taken from the agent's input.
- **Menu entries** show for an item only if every target matches: `-Extension` takes extensions without the dot,
  `-File` and `-Directory` limit the entry to files or folders. `-Before`/`-After` place an entry next to another
  one by title. The default menu has Open, View, Edit, Copy, Move, Rename, New folder…, Delete, Calculate size,
  Extract here, Unpack…, Pack…, Ask the agent…, Path to command line, Windows menu… and Properties.
- **In the F3 viewer** the "⋯" button in its bar (Shift+F10, the Menu key) shows the same menu for the viewed file,
  without View and New folder…, so a plugin's entries work there with nothing more to do. It acts on that file alone (`$selPaths`
  is the file; the panel's selection is set aside and comes back afterwards). An entry typed in the terminal runs
  with the viewer open, which then reads the file again (a turned image shows turned); a `-Silent` entry (by
  convention a dialog), a `-Terminal` one or a prompt closes the viewer first; a UI action runs as from the panel
  (Rename closes the viewer, since the name is edited in the panel).
  Only the viewer dialog over a panel has it: not a viewer window (Alt+F3), the gallery or files viewed from a list.
- **Submenus** (`-Menu`, API 1.11): entries (and separators) with `-Menu 'Resize'` show under one entry
  "Resize ▸", which opens beside it (hover, Right arrow or Enter; Left arrow or Escape goes back). The submenu
  stands where its first matching entry is, and shows only when at least one of its entries matches the targets.
  Titles are unique per submenu (`'50 %'` in Resize and in another submenu are two entries). Without
  `-Before`/`-After`, a new entry goes after the submenu's last entry; `-After 'Resize'` (a submenu's title) places
  after all of its entries. `Remove-PcMenuItem '50 %' -Menu 'Resize'` removes one entry, `Remove-PcMenuItem -Menu
  'Resize'` the whole submenu (of that scope). One level only: a submenu holds no submenus.
  ```powershell
  Add-PcMenuItem '50 %' { Resize-MediaItem $selPaths -Scale 50 } -Menu 'Resize' -Extension jpg, png -After 'Pack…'
  Add-PcMenuItem 'Max 1920' { Resize-MediaItem $selPaths -MaxSide 1920 } -Menu 'Resize' -Extension jpg, png
  ```
- **Toolbar `-Icon`** takes an icon name or a character of at most two letters (an emoji works). The names:
  - app: back forward up home history refresh find filter pack unpack swap star eye table copy move folderPlus
    trash file edit paste sort info windows check drive terminal agent plus code settings
  - files: folder folderOpen filePlus fileText fileCode image music video archive save
  - actions: download upload sync cut link external share compare play stop pause close minus print
  - things: terminalBox globe cloud git database server monitor process package lock unlock key shield user mail
    calendar clock bookmark tag flag heart bell bolt bug wrench rocket layers columns list grid hash help warning
    chat sun moon
- **Hotlist entries** (`Add-PcHotlistItem`, API 1.1) show in the directory hotlist (Ctrl+D) after the user's folders.
  See [Hotlist entries](#hotlist-entries-add-pchotlistitem).
- **File colours** (`Set-PcColor`, `Remove-PcColor`, API 1.7) colour names in the panels, the gallery and the list
  popup. See [File colours](#file-colours-set-pccolor-api-17).

#### Scope: `-Provider` and `-Path`

Keys, commands, agent prompts and menu entries can be limited to some panels:

```powershell
Set-PcKey F8 proc-kill -Provider PcScript -Path 'Proc:\' -Title 'Kill'      # in the Proc: drive only
if ($env:OneDrive) { Add-PcMenuItem 'Free up space' { $selPaths | ForEach-Object { attrib +U -P $_ } } -Path $env:OneDrive }
Add-PcCommand reg-export { reg export … } -Provider Registry                 # in registry panels only
```

- **`-Provider`** names the panel's provider: `FileSystem`, `Registry`, `Certificate`, `Environment`,
  `Archive` (inside an archive), `Network`, `PcScript` (plugin drives), … Several names: any of them.
- **`-Path`** is a wildcard (`*`, `?`, case-insensitive, `/` or `\`) matched against the panel's folder **or
  any folder above it**: `-Path 'C:\Users\me\OneDrive'` covers that folder and everything below it,
  `-Path 'Bookmarks:\'` (or `'Bookmarks:\*'`) a whole drive, `-Path '*\node_modules'` every such folder.
  Several: any of them. Only `*` and `?` are wildcards: `[` and `]` match themselves. Registry paths are written
  `HKCU:\…` / `HKLM:\…`. An empty `-Provider` or `-Path` (an unset variable) is an error and the entry is not added.
- With both, both must match. In the list popup (`Show-PcList`, Alt+F7 results) the list's provider and the
  folder of the item under the cursor count; while the terminal or the agent pane has the focus, the active
  panel's.
- **Where it matches, it wins:** a scoped key replaces the same chord's unscoped binding (F4 in the Bookmarks
  sample), the F-key bar shows its `-Title`, a scoped command replaces the command of the same name (keys and
  menu entries that name it run the scoped one), and a scoped menu entry hides the unscoped entry of the same
  title. Elsewhere it does nothing: a scoped command is not in the command palette there.
- **Same scope, same entry:** a later definition replaces an earlier one only with the same chord, name or title
  *and* the same `-Provider`/`-Path` (compared case-insensitively, in any order). `Remove-PcKey`,
  `Remove-PcCommand` and `Remove-PcMenuItem` remove only the entry of the scope they are given: `Remove-PcKey F8`
  keeps a plugin's `F8 -Provider PcScript`.
- Toolbar buttons have no scope.
#### UI action ids

```
cursorUp cursorDown cursorLeft cursorRight pageUp pageDown home end open openWith openArchive parent root switchPanel
toggleSelect toggleSelectSize selectUp selectDown selectPageUp selectPageDown selectHome selectEnd
selectMask deselectMask invertSelection selectAll deselectAll reread view viewWindow explain explainFactsOnly edit copy copyHere move rename
mkdir delete deletePermanent pack unpack drivesLeft drivesRight find goToFile openInOther swapPanels equalPanels back forward
columnsDialog fitColumns resetColumns
folderHistory nameToCmd pathToCmd dirToCmd paste sortName sortExt sortTime sortSize hotlist hotlistAdd toggleHidden
toggleTerminal focusNext focusPrev commandPalette settings about intro registerLicence jobs quickFilter quickSearch clearFilter contextMenu
shellMenu properties reloadKeys reloadPlugins openPlugins pluginSettings editKeys viewDefaultKeys
toggleAgent agentDockRight agentDockBottom agentNewChat agentExplainError agentSettings
editAgentInstructions viewAgentInstructions clipboardCopy clipboardCut copyPaths toggleView
normalView formatView galleryView usageView thumbBigger thumbSmaller
toolbarStyle openConfig openLogs clearJobs adminRun stopAdmin checkUpdate installUpdate newSession closeSession
nextSession prevSession
```

### Selection variables

Bindings and commands run in the main session and see what the panels show:

| Variable | Value |
| --- | --- |
| `$sel` | The selected items of the active panel, or the item under the cursor (FileInfo/DirectoryInfo on disk). |
| `$selPaths` | Their full paths. |
| `$cur` | The item under the cursor. |
| `$other`, `$otherPaths` | The same for the inactive panel. |
| `$target` | The inactive panel's folder (the copy/move target). |
| `$source` | The active panel's folder. |

While a list popup (`Show-PcList`) is open, `$sel` and `$selPaths` are its items.

A command started from the app keeps the values of the moment it was started, until it ends: selecting other items
meanwhile does not change them. When the terminal is busy, the user is asked where or when the command runs; it then
starts in the folder it was meant for, also in another tab. A command typed in the terminal sees the current selection.

### Cmdlets

pwshCommander's bridge module and init script provide these in the main session. A plugin's commands can use
them:

| Command | What it does |
| --- | --- |
| `Show-PcList [-InputObject] <items> [-Title <string>] [-Actions <hashtable[]>] [-Id <string>]` | Shows files, folders, archive entries or other items in the list popup, where the panel keys work on them. Also from the pipeline. `-Actions`: keys for that list only; `-Id` (API 1.5): shows them in place of the open list of that id (see List actions below). |
| `Select-PcItem [-InputObject] <items or names> [-Other] [-Add] [-Cursor]` | Sets the active (or `-Other`) panel's selection: `gci \| ? Length -gt 100MB \| Select-PcItem`. `-Cursor` (API 1.17) puts the cursor on the first item in the panel's folder instead, the selection unchanged; a file not listed yet (one your command just wrote) gets it at the next prompt's listing; an item elsewhere does nothing. |
| `Find-PcItem [-Path] [-Name] [-Exclude] [-Regex] [-Depth] [-Text] [-CaseSensitive] [-WholeWord] [-TextRegex] [-NotContaining] [-SearchArchive] [-File] [-Directory]` | Searches like Alt+F7, results as FileInfo/DirectoryInfo. Online-only cloud files are found by name without a download; `-Text` downloads those it reads. |
| `Copy-PcItem`, `Move-PcItem` `[-LiteralPath] <string[]> [-Destination] <string> [-Force]` | Copy and move files with the app's overwrite questions. Without `-Force`, an existing target is asked about in the app. |
| `Compress-PcArchive [-LiteralPath] [-DestinationPath] [-Force]`, `Expand-PcArchive [-LiteralPath] [-DestinationPath] [-Subfolder] [-Force]` | Pack and unpack. The extension chooses the format: `.zip`, `.tar`, `.tar.gz`, `.tar.bz2`, `.tar.zst` (created or added to), `.7z` (created only), and `.gz`, `.bz2`, `.zst` for a single file. `.rar` and `.xz`/`.tar.xz` can only be unpacked. `-Subfolder` unpacks each archive into a folder named after it (`backup.zip` → `backup\`). |
| `Copy-PcArchiveItem`, `Move-PcArchiveItem`, `Remove-PcArchiveItem`, `Rename-PcArchiveItem`, `New-PcArchiveFolder`, `Invoke-PcArchiveItem` | Work inside archives (any format to copy out of; zip and the tar family, except `.tar.xz`, to change), with paths such as `C:\a.zip\dir\file.txt`. |
| `Register-PcDrive`, `Copy-PcDriveItem` | A drive listed by the plugin's scriptblocks, and copying out of it: see Drives below. |
| `Show-PcDialog -Title -Fields [-Preview] -Command [-Items] [-Job] [-OkLabel]` | A form drawn by the app, with a live preview; on OK the command the plugin builds is typed: see Dialogs below. |
| `Register-PcColumn [-Name] <string> -Provider <string[]> [-Path <string[]>] [-Tag <string[]>] -Value <scriptblock> \| -Folder <scriptblock> [-Width <1-60>] [-Align Left\|Right]` | Adds a column to the panels: see Columns below (`-Folder`, `-Tag`: API 1.7). |
| `Register-PcFolderInfo [-Name] <string> -Provider <string[]> [-Path <string[]>] [-Tag <string[]>] [-Test <scriptblock>] [-Folder <scriptblock>]` | Tags a folder (a repository, a project…) for `-Tag` scopes, and gives it a status text (API 1.7): see Decorations below. |
| `Register-PcColor [-Name] <string> -Provider <string[]> [-Path <string[]>] [-Tag <string[]>] -Item <scriptblock> \| -Folder <scriptblock>` | Colours file names in the panels (API 1.7): see Decorations below. |
| `Add-PcColorRule [[-Pattern] <string[]>] [-Color <string>] [-Bold] [-Italic] [-Dim] [-Strike] [-Directory] [-File]` | Appends the `Set-PcColor` line of these arguments to the user's keys.ps1 and reloads the key mappings (API 1.7): see File colours below. |
| `Show-PcColorDialog [[-LiteralPath] <string[]>]` | The colour dialog (the palette's "Colour files and folders…", Settings → General → File colours): names, files or folders, colour and attributes, then `Add-PcColorRule` (API 1.7). |
| `Register-PcDescriber [-Name] <string> [-Extension <string[]>] [-Provider <string[]>] [-Path <string[]>] [-Contains <string[]>] [-Kind File\|Folder\|Item] [-Facts <scriptblock>] [-Instructions <string> \| -InstructionsFile <path>] [-MaxBytes <int>] [-Priority <int>] [-Version <string>] [-Tools Read] [-Vision]` | Tells the explain viewer (Ctrl+Shift+F3) what to gather about some files and what to ask the model (API 1.4): see Describers below. |
| `Unregister-PcDescriber [-Name] <string>`, `Get-PcDescriber [[-Name] <wildcard>]`, `Get-PcDescriber -Path <path>` | Drops a describer; lists them, or tells which one a file gets and why. |
| `New-PcSession [-Command] <string> [-Title <string>] [-Path <folder>]` | Opens a terminal tab that types the command once it is ready: see Terminal tabs below. |
| `Show-PcViewer [-Text] <string[]> [-Title <string>] [-Language <id>] [-Window]`, `Show-PcViewer -LiteralPath <file> [-Window]` | Shows text (a diff, a report) or a file in the F3 viewer (API 1.7): see Viewer below. |
| `Show-PcIntro` | The introduction in the terminal: features, keys, plugins, colour mode, Oh My Posh and the agent (API 1.18). The app runs it at its first start. |
| `Get-PcFileIndex` | The open index of Go to file (Ctrl+G; API 1.19): `Root`, `Kind`, `Files`, `State` and `TextSearch` (`Reading`, `Ready`; `TextSearch` `None` in a cloud folder) and `LastUsed`. Nothing when none is open. The index commands work in the terminal, keys.ps1 commands and actions, not in listing runspaces or `Invoke-PcAdmin`. |
| `Start-PcFileIndex [[-LiteralPath] <folder>] [-Wait] [-PassThru]` | Opens the index for a folder, in a git work tree for the whole tree (API 1.19). Default: the active panel's folder. The app holds one index and closes it after 10 minutes without use. `-Wait` returns when names and text can be searched. |
| `Update-PcFileIndex [-Wait] [-PassThru]` | Reads the folder of the open index again (API 1.19), as Ctrl+R in Go to file. |
| `Stop-PcFileIndex` | Closes the index (API 1.19). Until then Windows refuses to rename or move an indexed git work tree, and the folders above any indexed folder: `Stop-PcFileIndex; Rename-Item D:\src\app app2`. |
| `Clear-PcFileHistory` | Forgets which files were opened, which Go to file shows first (API 1.19). |
| `Set-PcClipboard [-LiteralPath] <string[]> [-Cut]` | Puts files on the clipboard as Explorer does. |
| `Start-PcJob Copy\|Move\|Recycle\|Delete\|Pack\|Unpack\|Extract <paths> [destination] [-Force]` (Unpack: also `[-Subfolder]`), `Start-PcJob Sync -InputObject <items> [-Delete] [-Force]` | Runs an operation as a background job in the jobs dropdown. `Sync` (API 1.5) runs `Sync-PcFolder` on `Compare-PcFolder`'s items. |
| `Edit-PcItem [-LiteralPath] <file> [-Editor <command>] [-Wait]` | Opens a file in the editor (API 1.23; F4 on content-store drives). One that is not on disk is downloaded, and every save goes back to its store: see Content stores below. `-Editor`: another command than the settings' (`{path}` is the file). `-Wait`: editing ends when that command returns, so the last save is sent and the copy removed then. |
| `Get-PcFileHash [-Path] <wildcards> \| -LiteralPath <string[]> [[-Algorithm] SHA256\|SHA1\|SHA384\|SHA512\|MD5]` | The hash of files on disk, streamed and stoppable, shaped like `Get-FileHash` (API 1.5). |
| `Compare-PcFolder [-Left] <folder> [-Right] <folder> [-Name <masks>] [-Exclude <masks>] [-Depth <int>] [-Content] [-Tolerance <seconds>] [-IgnoreHourShift] [-Mode TwoWay\|ToRight\|ToLeft] [-Mirror] [-IncludeEqual]` | Compares two folders; an item per difference with the action a sync would take (API 1.5): see Folders below. |
| `Sync-PcFolder [-InputObject] <items> [-Delete] [-Force]` | Carries out `Compare-PcFolder`'s items: copies, and with `-Delete` deletions to the Recycle Bin (API 1.5). |
| `Remove-ItemToRecycleBin [-LiteralPath] <string[]>` | Deletes to the Recycle Bin. |
| `Invoke-PcAdmin { … }`, `Stop-PcAdmin` | Runs a script block in the elevated helper (one UAC prompt per session), and ends it. |
| `Get-PcProcess [[-Id] <int[]>] [-Name <wildcard[]>] [-ChildOf <int>] [-Detail]` | The processes as a tree by parent, from one fast native snapshot (API 1.3): see Processes below. |
| `Get-PcService [[-Name] <wildcard[]>] [-DisplayName <wildcard[]>] [-Detail]` | The Windows services with state, startup type, account, process and dependencies, from one fast native snapshot (API 1.8): see Services below. |
| `Get-PcPort [[-Port] <int[]>] [-Protocol Tcp\|Udp] [-State <state[]>] [-ProcessId <int[]>]` | The TCP listeners and connections and the UDP sockets with their owning process and its services (API 1.21): see Network ports below. |
| `Convert-PcImage [-LiteralPath] <string[]> [-Format] Jpeg\|Png\|Tiff\|Bmp\|Gif\|Heic\|Webp\|Avif [-Destination] [-NamePattern] [-Quality] [-Scale\|-MaxSide\|-Width -Height] [-Fit] [-Upscale] [-Background] [-StripMetadata] [-TargetSize] [-SkipLarger] [-Optimize] [-Palette] [-ReplaceOriginal] [-AllowLarger] [-Rotate 90\|180\|270] [-Flip Horizontal\|Vertical] [-FfmpegPath] [-Force] [-WhatIf]` | Converts and resizes images with Windows (WIC), upright, metadata kept where the format holds it; WebP and AVIF through ffmpeg (API 1.9); a target size, lossless PNG, palettes and not writing what is not smaller (API 1.11); replacing the originals, which go to the Recycle Bin (API 1.12); turning, mirroring and replacing whatever the size (API 1.16): see Images below. |
| `Invoke-PcFfmpeg [-LiteralPath] <string> [-Destination] <string> [-Arguments <string[]>] [-InputArguments <string[]>] [-Duration] [-Note] [-FirstPass <string[]>] -FfmpegPath <string> [-Activity] [-ReplaceOriginal] [-SkipLarger] [-AllowLarger] [-Force] [-WhatIf]` | Runs ffmpeg per file, one after another, into a temporary file moved over the target, with the app's overwrite questions, progress (percent, speed, time left) and Ctrl+C (API 1.10); `-ReplaceOriginal` (API 1.12), `-AllowLarger` (API 1.16): see Video and audio below. |
| `Edit-PcImageMetadata [-LiteralPath] <string[]> [-Strip] [-Rotate 90\|180\|270] [-Flip Horizontal\|Vertical] [-Destination] [-NamePattern] [-ReplaceOriginal] [-Force] [-WhatIf]` | Removes metadata from JPEG, PNG and WebP and turns JPEGs by their EXIF orientation flag, without decoding the picture (API 1.16): see Image metadata below. |
| `Show-PcProperties [-LiteralPath] <string[]>` | Opens the Windows Properties sheet of files and folders on disk, as Alt+Enter does in a panel (API 1.3). |
| `Rename-PcItems [-LiteralPath] <string[]> [-NameMask <mask>] [-ExtMask <mask>] [-Search <s>] [-Replace <s>] [-Regex] [-Case Keep\|Lower\|Upper\|Title\|First] [-CounterStart <n>] [-CounterStep <n>] [-CounterDigits <1-18>] [-PassThru] [-WhatIf]` | Renames files and folders by masks, all or nothing, swaps included, with an undo log (API 1.5): see Multi-rename below. |
| `Get-PcRenamePlan` (the same parameters, without `-PassThru`) | What `Rename-PcItems` would do, per item: `Name`, `NewName`, `Status`, `Message`, `Path` (API 1.5). |
| `Undo-PcRename [-List]` | Renames the newest `Rename-PcItems` run back; `-List` shows the recorded runs (API 1.5). |
| `Get-PcFolderUsage [[-LiteralPath] <folder>] [-Depth <1-64>] [-AsTree]` | Disk usage of a folder on disk: its items with size on disk, logical length, share of the folder and counts, largest first (API 1.6): see Disk usage below. |
| `Get-PcGitRoot [[-LiteralPath] <folder>]` | The Git work tree a folder (or a file's folder) is in, without starting git: `Root`, `GitDir`, `StatusOff`; nothing outside one or inside `.git` (API 1.7): see Git below. |
| `Get-PcGitStatus [[-LiteralPath] <folder>] [-MaxAge <ms>] [-Refresh] [-NoIgnored]` | `git status` of that work tree, parsed and cached for the process (API 1.7): see Git below. |
| `Get-PcRepositoryCommand [[-LiteralPath] <folder>] [-AsFacts]` | The commands to open, set up, build, run and test the code repository or project in a folder, read from its files; nothing is run: `Group`, `Title`, `Command`, `Folder` (where to run it). `-AsFacts` returns what a describer's `-Facts` does, with the commands as `run` fences (API 1.20): see [Repository](#shipped-repository). |
| `Install-PcSkill [[-Agent] Claude\|Codex\|Copilot\|Gemini] [-Path <folder>] [-Force] [-WhatIf]` | Installs or updates the agent skill for writing plugins, by default for the agents found; `-Path` is the skills folder of another agent or of a project. `-Force` replaces an edited copy, which goes to the Recycle Bin. Only in the app's terminal, not while a plugin loads in the background (API 1.24). |
| `Show-PcSkillDialog` | The dialog that installs that skill (the palette's "Install plugin skill for AI agents…"; Settings → Plugins): the agents' folders with their state (API 1.24): see [Writing plugins with an AI agent](#writing-plugins-with-an-ai-agent). |
| `Uninstall-PcSkill` (the same parameters) | Removes the skill again, by default from both folders `Get-PcSkill` lists (API 1.24). |
| `Get-PcSkill` | The skill in the folders of the known agents: `Agents`, `Path`, `State` (`NotInstalled`, `Current`, `Outdated`, `Edited`, `Foreign`), `AppVersion` (API 1.24). |
| `Get-PcCloudRoot [-Refresh]` | The cloud folders of the user: OneDrive, Dropbox, Google Drive for desktop and other Cloud Files providers (API 1.6): see Cloud files below. |
| `Get-PcCloudState [-LiteralPath] <string[]>`, `Get-PcCloudState -InputObject <FileSystemInfo[]>` | Whether files of a cloud folder are online only, on the device or always kept there (API 1.6). |
| `Set-PcCloudState [-LiteralPath] <string[]> [-State] AlwaysKeep\|OnlineOnly\|Available [-WhatIf]` | "Always keep on this device", "Free up space", or neither, for files and folders with everything in them (API 1.6). |

`Get-Command <name> -Syntax` lists each one's parameters in the terminal.

#### Disk usage: `Get-PcFolderUsage` (API 1.6)

```powershell
Get-PcFolderUsage C:\Users\me | Select-Object -First 10 Name, Size, Percent, Files
Get-PcFolderUsage . -Depth 2 | Where-Object Size -gt 1GB
(Get-PcFolderUsage D:\ -AsTree).Children | Format-Table Name, Size, Folders
```

It walks the folder once, on up to 8 threads (2 on a rotating disk), reading each folder's entries in one call, so
every file's size on disk comes without a call per file. Junctions and folder links are not followed; folders that
cannot be read are skipped and counted. File-system folders only. The walk reports progress and stops with Ctrl+C.

- Each item is a `PwshCommander.Bridge.PcFolderUsage`: `Name`, `Path`, `IsFolder`, `Size` (size on disk: allocated
  bytes, ≈ 0 for OneDrive online-only files), `Length` (logical), `Percent` (of the folder above), `Files`,
  `Folders`, `Inaccessible` and `Depth` (1 for the folder's own items).
- `-Depth n` writes each folder's items after it, down to n levels. `-AsTree` writes one object for the folder, its
  subfolders (all levels, largest first) in `Children`; files are not included there.
- The panel's disk usage view (action `usageView`, Ctrl+Shift+F2 with the shipped DiskUsage plugin) shows the same
  numbers with bars.

#### Processes: `Get-PcProcess` (API 1.3)

`Get-PcProcess` writes a `PwshCommander.Bridge.PcProcess` per process: `Id`, `ParentId` (the parent in the tree;
0 for a root), `ParentProcessId` (what Windows recorded), `Name` (without `.exe`), `ImageName`, `Path`, `User`,
`SessionId`, `Cpu` (percent of all processors since the previous snapshot; `$null` on the first), `CpuTime`,
`WorkingSet`, `PrivateBytes`, `Threads`, `Handles`, `Priority`, `StartTime`, `ChildCount` and, with `-Detail`,
`CommandLine`.

- **One snapshot for all:** it reads every process at once without opening them (protected ones show too), and
  is shared by every runspace of the pwsh process; a snapshot younger than 0.5 s is reused. Listing 600 processes
  takes about 15–40 ms.
- **The tree:** a process's parent is the one Windows recorded only while that one runs and started before it
  (a parent that exited, or whose id a newer process took, makes it a root). `-ChildOf 0` gives the roots,
  `-ChildOf <id>` the children of that process.
- `Path` and `User` stay empty where Windows refuses to tell (other users' and protected processes, when not
  elevated).

#### Services: `Get-PcService` (API 1.8)

`Get-PcService` writes a `PwshCommander.Bridge.PcService` per service, sorted by name: `Name`, `DisplayName`,
`Status` (`Stopped`, `StartPending`, `StopPending`, `Running`, `ContinuePending`, `PausePending`, `Paused`, as
`Get-Service` names them), `StartType` (`Automatic`, `AutomaticDelayedStart`, `Manual`, `Disabled`, as
`Set-Service -StartupType` names them, or `Boot`/`System`; `$null` where Windows refuses to tell), `UserName` (the
account), `ProcessId` (0 when not running), `ServiceType`, `CanStop`, `CanPauseAndContinue`, `BinaryPathName`,
`RequiredServices`, `DependentServices` (names) and, with `-Detail`, `Description`.

- **One snapshot for all:** one enumeration of every service plus each one's configuration, shared by every
  runspace of the pwsh process and reused for 0.3 s: about 50 ms for 330 services, where `Get-Service` with the
  same properties takes 300 ms.
- `-Name` takes wildcards; a name without wildcards that matches no service is an error
  (`NoServiceFoundForGivenName`), as with `Get-Service`. `Get-PcService … | Stop-Service` works.
- `DependentServices` are the services among these that name it in their `RequiredServices` (drivers and load
  order groups are left out).

#### Network ports: `Get-PcPort` (API 1.21)

`Get-PcPort` writes a `PwshCommander.Bridge.PcPort` per socket, sorted by local port: `Protocol` (`Tcp`, `Udp`),
`AddressFamily`, `LocalAddress`, `LocalPort`, `RemoteAddress` and `RemotePort` (empty and 0 for listeners and UDP),
`State` (`Listen`, `Established`, `TimeWait`…, as .NET's `TcpState` names them; `$null` for UDP), `ProcessId`,
`ProcessName`, `Path`, `User` and `Services` (the names of the running services the process hosts).

- `-Port` is the local port. A port nobody uses gives nothing and is no error:
  `if (-not (Get-PcPort 3000 -State Listen)) { npm start }`.
- It reads Windows' own tables, without administrator rights: a few milliseconds, where `Get-NetTCPConnection` takes
  about a second. Services are read again when a new process owns a socket, or after 30 s.
- `ProcessId` is 0 for closed connections Windows still remembers (`TimeWait`). `ProcessName` is empty when the
  process has exited but one it started still holds the socket. `Path` and `User` stay empty where Windows refuses to
  tell.

#### Multi-rename: `Rename-PcItems` (API 1.5)

`Rename-PcItems` renames files and folders (FileSystem only, not inside archives) the way Total Commander's
multi-rename tool does. The paths' order (arguments, then the pipeline: `gci *.jpg | Rename-PcItems -NameMask
'img_[C]' -CounterDigits 3`) is the counter's order.

| Placeholder | Value |
| --- | --- |
| `[N]`, `[E]` | the name without extension; the extension without the dot |
| `[P]`, `[G]` | the parent and the grandparent folder's name |
| `[N3]`, `[N2-5]`, `[N2,5]`, `[N2-]` | the 3rd character; characters 2 to 5; 5 characters from the 2nd; from the 2nd on (also for E, P, G) |
| `[N-3-]`, `[N-5,2]` | counted from the end: the last 3; 2 characters from the 5th last |
| `[C]`, `[C10+5:3]` | the counter (`-CounterStart`, `-CounterStep`, `-CounterDigits`), or with its own start, step and digits |
| `[Y]` `[y]` `[M]` `[D]` `[h]` `[m]` `[s]`, `[YMD]`, `[hms]` | the last write time: year, 2-digit year, month, day, hour, minute, second; several letters in one bracket |
| `[U]`, `[L]`, `[F]`, `[n]` | from here on: upper case, lower case, first letter of each word upper, as it is |
| `[[]`, `[]]` | the characters `[` and `]` |

- **Steps:** the masks give the name (`-NameMask`, default `[N]`) and extension (`-ExtMask`, default `[E]`; empty =
  no extension); then `-Search`/`-Replace` on the whole new name (plain text ignoring case, several terms
  separated by `|`; with `-Regex` a .NET regular expression, `$1` in the replacement); then `-Case` (Title: each
  word of the name, the extension lower case).
- **All or nothing:** an invalid new name (empty, characters Windows refuses, a trailing dot or space, `CON`, `NUL`
  …), two items on one name, or a name that exists and stays makes the whole command fail before anything is
  renamed. Swaps and chains (`a→b`, `b→a`) and case-only renames work. When a rename fails half way (a file in
  use, access denied), the renames already done are undone; access denied offers "Retry as administrator".
- **Undo:** each run is recorded in `%LOCALAPPDATA%\pwshCommander\rename-undo` (the newest 20). `Undo-PcRename`
  renames the newest run back and forgets it, so running it again goes one run further back.
- `Get-PcRenamePlan` takes the same parameters and changes nothing: one `PwshCommander.Bridge.RenamePlanItem`
  per item, `Status` `Unchanged`, `Rename`, `Conflict` or `Invalid` with a `Message`. Use it for a preview.

#### Folders: `Compare-PcFolder`, `Sync-PcFolder`, `Get-PcFileHash` (API 1.5)

```powershell
Compare-PcFolder C:\src D:\backup\src -Mode ToRight -Mirror | Sync-PcFolder -Delete    # make the backup equal
Compare-PcFolder .\a .\b -Content -Name *.cs -Exclude bin, obj | Format-Table Path, Status, Action
Get-PcFileHash *.iso -Algorithm SHA1
```

`Compare-PcFolder` enumerates both folders (junctions and folder links are not followed) and writes a
`PwshCommander.Bridge.CompareItem` per difference (with `-IncludeEqual` also per equal file):

| Property | Value |
| --- | --- |
| `Path` | The path below both folders (`sub\file.txt`). |
| `Status` | `LeftOnly`, `RightOnly`, `LeftNewer`, `RightNewer`, `Differs` (same time, other size or content; or a file against a folder), `Equal`, `Error` (unreadable; see `Note`). |
| `Action` | What `Sync-PcFolder` does: `ToRight`, `ToLeft`, `Skip`, `DeleteLeft`, `DeleteRight`, `None` (equal). Settable; `CanDo(<action>)` tells whether it fits the item. |
| `SuggestedAction` | The action the compare chose by `-Mode`. |
| `IsFolder` | A folder on one side only (copied or deleted whole), or a file on one side and a folder on the other. |
| `LeftPath`, `RightPath`, `LeftExists`, `RightExists`, `LeftLength`, `RightLength`, `LeftTime`, `RightTime`, `Note` | Both sides as the compare found them. |

- **Times** count as equal within `-Tolerance` seconds (default 2: FAT, exFAT and many shares); `-IgnoreHourShift`
  also takes times exactly an hour apart as equal (daylight saving on FAT drives). `-Content` compares the bytes of
  files of equal size (stopping at the first difference): equal bytes are `Equal` whatever the dates say.
- **Masks:** `-Name` picks files (a mask without wildcards matches inside names, as in Find files), `-Exclude`
  leaves out files and folders. With masks, a folder on one side only is listed file by file; without, it is one
  item. `-Depth 0` compares the two folders' files only.
- **Suggested actions:** `TwoWay` copies the side that is alone or newer and skips `Differs` (the user decides).
  `ToRight` copies what is alone, newer or different on the left and skips the rest; with `-Mirror` it also
  overwrites newer files on the right and marks files only on the right `DeleteRight`. `ToLeft` the other way.
- **`Sync-PcFolder`** takes the items (pipeline or `-InputObject`, also as plain objects with those properties). It
  first checks that each source (and each item to delete) is still as the compare found it, by size and time, and
  skips changed ones with a warning. A target that existed at the compare and did not change is overwritten
  without asking, since the action chose it; any other existing target is asked about in the app (`-Force`:
  never). Deletions run only with `-Delete`, to the Recycle Bin. Progress follows the bytes, Ctrl+C stops it (a
  partly copied file is removed), and it writes a summary (`Copied`, `ToCopy`, `Deleted`, `ToDelete`, `Changed`).
- **`Get-PcFileHash`** gives `Algorithm`, `Hash` (upper-case hex), `Path` and `Length`, with progress on files over
  64 MB; folders are an error.

#### Images: `Convert-PcImage` (API 1.9)

```powershell
Convert-PcImage *.png -Format Jpeg -Quality 85 -MaxSide 1920 -Destination D:\web   # resized JPEGs in D:\web
Get-ChildItem *.jpg | Convert-PcImage -Format Png -Width 256 -Height 256 -Fit Cover -NamePattern '[N]_thumb'
Convert-PcImage photo.heic -Format Webp -FfmpegPath (Get-Command ffmpeg).Source -WhatIf
```

- **Each image** is decoded by Windows (WIC, with the codecs installed: HEIC, WebP, AVIF… through their Store
  extensions), turned upright by its EXIF orientation, resized, and written to `-Destination` (created when missing;
  default: next to it) as `-NamePattern` (`[N]` is its name without extension) plus the format's extension (`jpg`,
  `png`, `tif`, `bmp`, `gif`, `heic`, `webp`, `avif`). Only the first frame of an animation is converted.
- **Size**: one of `-Scale` (percent), `-MaxSide` (the longest side), or `-Width` and/or `-Height` with `-Fit`
  `Contain` (inside the box, the default), `Cover` (fills it, cropped in the middle) or `Stretch`. Images do not
  grow unless `-Upscale`.
- **Writing**: JPEG (`-Quality`, default 90), PNG, TIFF (zip compressed), BMP, GIF and HEIC (needs Windows' HEIF
  and HEVC extensions) by Windows; WebP (`-Quality`, default 80) and AVIF (default 60) by ffmpeg, which `-FfmpegPath`
  names. An image Windows cannot read is decoded by ffmpeg too, when given. Transparency is drawn on `-Background`
  (`#FFFFFF` by default; a colour name works) for JPEG, BMP and HEIC, and kept in PNG, TIFF, GIF, WebP and AVIF.
- **Metadata**: JPEG and TIFF keep the EXIF (with GPS) and XMP, with the orientation set to 1; JPEG, PNG and TIFF
  keep the colour profile where Windows' encoder takes it. The other formats keep none. `-StripMetadata` writes none. The file's dates are the
  source's.
- **Never the source**: a target that is the image itself is an error. An existing target is asked about in the
  app before anything is converted (`-Force`: overwritten); Skip gives a `Skipped` row.
- **Smaller files** (API 1.11): `-TargetSize 2MB` (JPEG, WebP, AVIF) writes the highest quality whose file fits (a
  search of at most 7 encodes; the note says which quality, or that quality 5 is still above). `-Optimize` (PNG)
  writes the strongest lossless compression and `-Palette 256` (PNG, GIF; 2…256) at most that many colours,
  dithered; both by ffmpeg. `-SkipLarger` writes nothing when the result is not smaller than the source: a `Larger`
  row with its size instead.
- **Replacing originals** (`-ReplaceOriginal`, API 1.12): the result is written next to the image (no
  `-Destination`; the same name with `[N]`, the image's own extension when the format stays, else the new one) and
  takes its place only once it is written, reads back (decoded again) and is smaller; then it gets the image's dates
  and attributes (read-only, hidden…), the image goes to the **Recycle Bin**, and the new file is renamed into place
  (a `Replaced` row). Not smaller: a `Larger` row, nothing written. On a drive without a Recycle Bin (network shares,
  removable drives: `[PwshCommander.Bridge.MediaReplace]::NoRecycleBin($path)` says why) the image is an error, never
  deleted for good. Any failure, or Ctrl+C, keeps the image and removes the temporary file; images already done stay
  replaced. A target that is another image being replaced is an error.
- **Turning** (API 1.16): `-Rotate 90|180|270` (clockwise; -90 is 270) and `-Flip Horizontal|Vertical` turn and
  mirror the upright picture (mirrored first); the orientation written is 1. `-AllowLarger` lets `-ReplaceOriginal`
  replace with a result that is not smaller (a turned or cleaned image need not be); not with `-SkipLarger`.
  `[PwshCommander.Bridge.ImageOrientation]::Compose($orientation, $flip, $rotate)` is the EXIF orientation (1–8)
  after such a mirror and turn.
- One `PcImageResult` per image, in the order given: `Status` (`Converted`, `Replaced`, `Skipped`, `Larger`, `WhatIf`), `Source`,
  `Path`, `Name`, `Format`, `SourceWidth`, `SourceHeight`, `SourceLength`, `Width`, `Height`, `Length`, `Engine`
  (`WIC` or `ffmpeg`) and `Note` (transparency drawn, metadata left out, first of N frames…). `-WhatIf` gives the
  rows with the planned size and writes nothing. Images are converted in parallel (`-ThrottleLimit`, default the
  processor count up to 8), with progress; Ctrl+C stops it and leaves no partial file.

#### Image metadata: `Edit-PcImageMetadata` (API 1.16)

```powershell
Edit-PcImageMetadata *.jpg -Strip -Destination D:\share          # copies without EXIF, GPS, XMP, comments
Edit-PcImageMetadata IMG_0042.jpg -Rotate 90 -ReplaceOriginal    # turned by its orientation flag, in place
```

- **Edits the file's bytes**, never the picture: nothing is decoded or encoded, so nothing is lost. JPEG, PNG and
  WebP (by their first bytes); anything else is an error per file (`Convert-PcImage` re-encodes it).
- **`-Strip`** removes JPEG's EXIF (with GPS), XMP, IPTC, comments, JFXX thumbnails, MPF and other APPn blocks and
  what follows the picture (a phone's motion clip); JFIF, the colour profile (ICC) and Adobe's colour block stay, and
  an orientation other than 1 is written again in a new EXIF block that holds only it. PNG keeps the chunks a
  picture needs (colour, transparency, animation) and loses text, XMP, EXIF and time; WebP loses its EXIF and XMP
  chunks and their flags.
- **`-Rotate 90|180|270` and `-Flip Horizontal|Vertical`** (JPEG only; mirrored first, then turned, as shown) set the
  EXIF orientation: in place where it is, added to the EXIF block where it is not (its first directory written
  again at the block's end, so no offset moves), or a new EXIF block; XMP's `tiff:Orientation` follows. PNG and WebP
  are errors (`Convert-PcImage -Rotate -Flip`).
- Writes next to each image, or into `-Destination`, as `-NamePattern` (`[N]`: its name) with its own extension; the
  file's dates are kept. A target that is the image itself is an error; an existing one is asked about (`-Force`:
  overwritten). **`-ReplaceOriginal`** edits in place (no `-Destination`, no other name): the result must read back,
  then the original goes to the Recycle Bin, as for `Convert-PcImage`; an image with nothing to change is left alone
  (an `Unchanged` row).
- One `PcImageResult` per image: `Status` (`Converted`, `Replaced`, `Unchanged`, `Skipped`, `WhatIf`), `Source`,
  `Path`, `Name`, `Format` (`Jpeg`, `Png`, `Webp`), `SourceLength`, `Length`, `Engine` (`lossless`) and `Note`
  (`removed EXIF, XMP; orientation kept`, `orientation 6 → 3`, `nothing to change`).

#### Video and audio: `Invoke-PcFfmpeg` (API 1.10)

```powershell
Invoke-PcFfmpeg clip.mov D:\out\clip.mp4 -Arguments '-c:v','libx264','-crf','23','-c:a','aac' -Duration 00:01:30 -FfmpegPath $ff
[pscustomobject]@{ Source = 'a.mkv'; Target = 'a.mp4'; Arguments = '-c','copy'; Note = 'remux' } | Invoke-PcFfmpeg -FfmpegPath $ff -WhatIf
```

- **Runs ffmpeg** for each source, one after another (an encoder uses every core), as
  `ffmpeg <-InputArguments> -i <source> <-Arguments> <temporary file>`; the plugin chooses the options. The output
  goes to a temporary file next to the target (same extension, so ffmpeg picks the container by it) and is moved
  over the target when ffmpeg succeeds, with the source's dates. A failure is an error with ffmpeg's last message.
- **Progress** from ffmpeg's `-progress`: with `-Duration` (the length written) the percent, speed and time left
  (`clip.mp4: 42%, 3.1× speed, 1:20 left`), else the time written; several files also get an overall bar ("2 of 5",
  by duration). `-Activity` names the bar. **Ctrl+C** (or Stop-Job) ends ffmpeg and removes the partial file.
- **Never the source**: a target that is the source is an error, as are two sources on one target. Existing
  targets are asked about in the app before anything runs (`-Force`: overwritten); Skip gives a `Skipped` row.
- **Replacing originals** (`-ReplaceOriginal`, API 1.12): the target is the source itself or a file next to it. Once
  ffmpeg succeeded, the result must be smaller (else a `Larger` row, nothing written) and probe (ffprobe next to
  ffmpeg) with `-Duration` within a second or 2 % (without ffprobe, the length ffmpeg reported); then it gets the
  source's dates and attributes, the source goes to the **Recycle Bin**, and the result is renamed into place (a
  `Replaced` row). No Recycle Bin, a failed check, an error or Ctrl+C: the source is kept and the temporary file
  removed.
- **Not bigger** (`-SkipLarger`, API 1.13): a result that is not smaller than its source is not written: a `Larger`
  row with the size it had. **`-AllowLarger`** (API 1.16) lets `-ReplaceOriginal` replace with a result that is not
  smaller (a remux without tags, a rotation flag); not with `-SkipLarger`.
- **Two passes** (`-FirstPass`, API 1.13): ffmpeg runs first with these output options and the output `NUL` (give
  `-f null`, and the same `-pass 1 -passlogfile <prefix>` your `-Arguments` have as `-pass 2`), then as usual. Each
  pass is half of the file's progress (`clip.mp4 (pass 1 of 2): 20%, …`); a failing first pass says so. The log
  files are yours to remove.
- Takes parameters or objects with `Source`, `Target`, `Arguments`, `InputArguments`, `Duration`, `Note` and `FirstPass`. One
  `PcMediaResult` per file: `Status` (`Converted`, `Replaced`, `Larger`, `Skipped`, `WhatIf`), `Source`, `Path`, `Name`,
  `SourceLength`, `Length`, `Duration`, `Elapsed`, `Note` (passed through) and `Command` (the ffmpeg command line,
  writing to the real target, to read or run by hand).

#### Git: `Get-PcGitRoot`, `Get-PcGitStatus` (API 1.7)

```powershell
Get-PcGitRoot -LiteralPath C:\src\app\lib          # Root C:\src\app, GitDir C:\src\app\.git, StatusOff False
$s = Get-PcGitStatus -LiteralPath C:\src\app\lib
$s.Branch, $s.Ahead, $s.Behind, $s.Items.Count
$s.StatesFor('C:\src\app\lib', [string[]]('a.cs', 'new'))   # name → PcGitState {XY; Kind; Aggregate}
```

- **`Get-PcGitRoot`** walks up from the folder to the first `.git` folder or `.git` file (worktrees, submodules); no
  process runs, and the answer is cached 5 seconds (misses too), so it is cheap enough for a folder info's `-Test`.
  `StatusOff` is true when the repository's config says `git config pwshcommander.status false` (read from the
  config file itself; includes are not followed).
- **`Get-PcGitStatus`** runs `git --no-optional-locks status --porcelain=v2 -z --branch --untracked-files=normal
  --ignored=traditional` in the work tree's root (hidden, `GIT_OPTIONAL_LOCKS=0`, so it never takes `index.lock` from
  your own git commands; stopped after 10 s, `PWSHCMD_GIT_TIMEOUT` in ms), once per work tree at a time: callers of
  the same work tree wait for that run, and a result younger than `-MaxAge` (default 1500 ms) is reused, in every
  runspace of the session. `-Refresh` runs it again; `-NoIgnored` leaves ignored items out. git is the first
  `git.exe` on PATH, or `PWSHCMD_GIT`.
- It returns nothing outside a work tree, else a `PcGitStatus`: `Root`, `GitDir`, `Branch` (`(detached)` when
  detached), `Head` (short id), `Upstream`, `Ahead`, `Behind`, `Operation` (None, Merge, Rebase, CherryPick, Revert,
  Bisect), `Items`, `StatusOff`, `Error`, `Elapsed`, `At`. With `StatusOff` it does not run git and has no items.
  A failure is not thrown: `Error` says why ("git was not found", the timeout, "Git refuses this repository (owned
  by another user)" with the `safe.directory` command to trust it).
- `Items` are `PcGitItem`s: `Path` (relative to the root), `FullPath`, `Index` and `WorkTree` (git's letters), `XY`
  (both, as `git status --short` shows them: `M `, ` M`, `??`…; empty for ignored items), `Kind` (Modified, Added,
  Deleted, Renamed, Copied, TypeChanged, Untracked, Ignored, Conflict), `OrigPath` (renames), `IsFolder` (an untracked
  or ignored folder git reports once, `dir/`), `Submodule`.
- `StatesFor($Folder, $Names)` and `StateOf($FullPath)` look names up without walking the items: a file's own state;
  a folder's `Aggregate` state, the strongest kind under it (conflict, then a change, then something new) with `UU`,
  ` M`, `A ` or `??`; inside an untracked or ignored folder every name is untracked or ignored. Ignored files do not
  mark their folders.

#### Cloud files: `Get-PcCloudRoot`, `Get-PcCloudState`, `Set-PcCloudState` (API 1.6)

```powershell
Get-PcCloudRoot | Format-Table Name, Provider, Path, OnDemand
Get-ChildItem ~\OneDrive\Photos | Get-PcCloudState | Where-Object State -eq OnlineOnly
Set-PcCloudState -LiteralPath ~\OneDrive\Archive -State OnlineOnly     # Free up space
```

- **`Get-PcCloudRoot`** writes a `PwshCommander.Bridge.PcCloudRoot` (`Name`, `Provider`, `Path`, `OnDemand`) per
  folder that exists: the Cloud Files sync roots registered for the user (OneDrive's accounts and synced libraries,
  Dropbox, iCloud, Box…; `OnDemand` true), OneDrive's accounts from its settings, Dropbox's folders from its
  `info.json`, Google Drive for desktop's volume (labelled "Google Drive", at its `My Drive`) and mirror folder
  (`~\My Drive`), then the entries of `$env:PWSHCMD_CLOUD_ROOTS` (`Provider|Name|Path`, separated by `;`, on demand:
  a provider this list does not know). The list is kept for 30 seconds in the process; `-Refresh` reads it again.
- **`Get-PcCloudState`** gives `Path`, `State`, `Pinned`, `Unpinned` and `Root` from the item's attributes (no
  network, no download): `AlwaysKeep` (pinned), `OnlineOnly` (only in the cloud, or freeing up was asked),
  `Available` (on the device), `None` outside an `OnDemand` folder. A folder's state is its own, not its files'.
- **`Set-PcCloudState`** sets the attributes Explorer's commands set (`attrib +P -U`, `-P +U`, `-P -U`) on each
  item and on everything in a folder (junctions and symbolic links are not followed); the provider then downloads or
  frees the files in the background. Only inside an `OnDemand` folder, else an error (`NotInCloudFolder`). Progress
  shows the items done; Ctrl+C stops it.
- Google Drive's streaming volume is no Cloud Files provider: it has no state and no actions.

### Drives: `Register-PcDrive`

A plugin can add a drive whose folders it lists itself: a tree of anything (bookmarks, a web API, database
tables, cloud storage). It is an ordinary PowerShell drive (provider `PcScript`), so `cd Name:\`, `gci`,
`Get-Item`, `Test-Path`, `Remove-Item`, `Rename-Item` and `New-Item` work in the terminal. The panels list it
like any other drive, and it shows in the drive menu (Alt+F1/Alt+F2) after the disks.

```
Register-PcDrive [-Name] <string> -List <scriptblock> [-Item <scriptblock>] [-Remove <scriptblock>]
                 [-Rename <scriptblock>] [-NewItem <scriptblock>] [-Copy <scriptblock>] [-Read <scriptblock>]
                 [-Description <string>] [-Icon <string>] [-Refresh <interval>]
```

Paths reach the scriptblocks relative to the drive's root, without the drive: `''` is the root, `Work\Docs` is
`Name:\Work\Docs`.

| Parameter | Called as | Does |
| --- | --- | --- |
| `-List` | `param($Path)` | Returns the items of the folder `$Path`. Required. |
| `-Item` | `param($Path)` | Returns the one item at `$Path`. Optional: without it, the parent folder is listed and the item found by name. Give it when listing is slow. |
| `-Remove` | `param($Path)` | Deletes the item and anything in it. F8, `Remove-Item`. |
| `-Rename` | `param($Path, $NewName)` | Renames the item. Shift+F6, `Rename-Item`. |
| `-NewItem` | `param($Path, $ItemType, $Value)` | Creates the item. F7 creates folders (`$ItemType` = `Directory`); `New-Item -Path X:\a -Value …` passes `$Value`. |
| `-Copy` | `param($Path, $Destination)` | Copies the item out. F5 and `Copy-PcDriveItem`. `$Destination` is a full path: a folder on disk (`C:\dir`), a path on a plugin drive (`Name:\dir`), or what was typed. |
| `-Read` | `param($Path)` | The item's text for the viewer (F3, Alt+F3): a string, or `@{ Text = …; Language = 'json' }` so it is highlighted although the name has no extension (any language the viewer knows: `json`, `yaml`, `xml`, `ini`, `powershell`…). Without it, or when it gives nothing (a folder), F3 shows the item's properties as `Format-List` does. API 1.3: set `ApiVersion = '1.3'` and `MinAppVersion` to the first app that has it. |

- **Items** are objects with a `Name` (no `\`) and `IsContainer` (or `PSIsContainer`) `$true` for folders.
  `Length` (bytes) and `LastWriteTime` (a DateTime) fill the Size and Date columns; a folder with a `Length` shows
  it too (and sorts by it) instead of `<DIR>`. Ext, Size, Date and Attr columns that no item of a folder fills are
  left out there (a folder fills Size with `<DIR>`), so plugin columns get the room; on disk they show, unless the panel is too narrow (Attr, then Date, then Size give way to the names). Any other properties are yours: `$cur`, `Get-Item` and `Show-PcList`
  hand the objects back as they are.
- **F3** shows an item's properties, as `Format-List` writes them (your list view, if your format file has one),
  folders included. Give `-Item` when the listing does not carry everything worth showing.
- **Format view:** give the items a type name (`PSTypeName = 'MyPlugin.Item'`) and ship a `.format.ps1xml` with a
  table view for it, loaded with `Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'MyPlugin.format.ps1xml')`
  in the entry script. The panel's format view (the table button) then shows its columns.
- **Missing operations:** an operation the plugin gives no scriptblock for says so, in the panel and in the
  terminal. F6 (move) and F4 (edit) never work on a plugin drive, nor does copying into one from another panel;
  pack, find and the clipboard work on disk only.
- **Errors:** what a scriptblock throws is the operation's error. A failing `-List` is the panel's error.
- **`-Refresh`** re-lists a panel showing the drive at that interval, keeping cursor and selection: seconds
  (`5`), a TimeSpan, or `'500ms'`, `'2s'`, `'1m'`. At least 0.5 s. Without it, the panel lists when it opens a
  folder, at the next prompt and on Ctrl+R.
- **`-Icon`** is a toolbar icon name or a glyph, shown in the drive menu; `-Description` labels it there.
- **Where it runs:** the scriptblocks run in the runspace that is asked: the listing pool for the panels, the
  terminal for typed commands. Each loaded the plugin, so its functions and `$script:` variables are there, but
  **state is not shared between them**. Keep the data where all can read it (a file, a service), as the Bookmarks
  sample does, or make it derivable.
- **Name:** letters, digits and `_`, starting with a letter; registering a name again (a reload) updates that
  drive. A name already used by another provider's drive is an error. A drive no plugin registers any more is
  removed on reload.

`Copy-PcDriveItem [-LiteralPath] <string[]> [-Destination] <string>` runs a plugin drive's `-Copy` (Copy-Item cannot
copy out of a provider into the file system).

### Dialogs: `Show-PcDialog`

A plugin describes a form; the app draws it in its own style, keyboard first. Nothing runs hidden: on OK the
plugin returns the **text of a command**, and the app types it in the terminal, where it is echoed and kept in
history like any other.

```powershell
Show-PcDialog -Title 'Rename with pattern' -OkLabel 'Rename' -Fields @(
    @{ Name = 'Find'; Label = '&Find' }
    @{ Name = 'Regex'; Label = 'Regular e&xpression'; Type = 'Bool' }
    @{ Name = 'Case'; Label = '&Case'; Type = 'Choice'; Options = 'Keep', 'Lower', 'Upper' }
) -Preview {
    param($Values, $Items)
    Get-MyPlan $Values $Items | Select-Object Name, 'New name'      # rows shown as a table
} -Command {
    param($Values, $Items, $AsJob)
    $q = { param($s) [PwshCommander.Bridge.Engine]::Quote($s) }      # see "Quote every value" below
    "Rename-Item -LiteralPath $(& $q $Items[0].FullName) -NewName $(& $q $Values.Find)"   # typed on OK
}
```

- **It returns at once.** The dialog shows when no other dialog is open (several queue up). The command that
  called `Show-PcDialog` is long finished when the user presses OK.
- **Fields** are hashtables: `Name` (required, unique), `Label` (default: the name; an `&` marks the Alt+letter
  that reaches the field), `Type` and `Default`:

  | Type | Value in `$Values` | Extra keys |
  | --- | --- | --- |
  | `Text` (default) | string | |
  | `Multiline` | string (lines joined with LF); Enter is a new line, Ctrl+Enter is OK | |
  | `Bool` | `$true` / `$false` | |
  | `Choice` | the chosen option | `Options` (required); the default is the first unless `Default` names one |
  | `Number` | double | `Min`, `Max` |
  | `Path` | string, with a Browse button | `Folder = $true` picks a folder instead of a file |

  Any field may also have `Inline = $true`: it goes on the line of the field before it, its label before its
  control (counter start, step and digits side by side). A `Text` or `Multiline` field may have `Insert`, a list of
  texts (`'[N]'`) or `@{ Text = '[C]'; Label = 'Counter' }`: a menu next to the field inserts the chosen text at
  the caret (API 1.5).

  A field without a `Name`, a name used twice, an unknown `Type`, a `Choice` without `Options`, `Inline` on the
  first field or `Insert` on another type is an error at `Show-PcDialog`.
- **`-Preview`** (optional) runs after each change, 300 ms after typing stops; its output shows as a table under
  the fields: objects by their properties (their default display set if they have one), hashtables by key,
  strings and numbers as one `Value` column; at most 1000 rows and 8 columns. A thrown error shows instead of the
  table. It is stopped after 10 seconds. A row with a property or key `PcState` is coloured by it: `error`,
  `warning`, `changed` or `muted`; `PcState` is not shown as a column, and the footer counts the errors and
  warnings (API 1.5).
- **`-Command`** runs on OK (Enter) and returns the command text: one string, or several lines that are typed
  together. A thrown error, or no text at all, is shown as a message and nothing is typed. With `-Job`, the
  dialog also offers **As job** (Shift+Enter), and `$AsJob` is `$true` then: return a `Start-PcJob …` or
  `Start-ThreadJob { … }` command for it. `-Command` is stopped after 10 seconds too.
- **Quote every value** you put in the command text, file names included: `[PwshCommander.Bridge.Engine]::Quote($s)`
  gives a single-quoted literal. Doubling `'` yourself is not enough: PowerShell also takes the typographic quotes
  ‘ ’ ‚ ‛ as quotes, so a file named `x’; Remove-Item …; ’.txt` would end your string and add a command.
- **`$Items`** is `-Items`, by default `$sel` when `Show-PcDialog` ran (the selection, or the item under the
  cursor). They reach the scriptblocks as plain objects: files and folders as `FileInfo`/`DirectoryInfo`, a
  `PSCustomObject` as a copy of its properties.
- **Where they run:** both scriptblocks are sent **as text** to the background lane (the listing pool), which
  loads your plugin too. So they can call your plugin's functions and use their parameters, but **not** variables
  of the session, of the function that called `Show-PcDialog` (no closures: `$using:` and `GetNewClosure()` do
  not help), or modules the user imported in the terminal. Keep the work in a function of your plugin and call
  it from both, as the Renamer sample does.
- **Keys:** Tab moves between fields, Enter is OK, Shift+Enter as job (with `-Job`), Esc cancels. A click outside
  does not close the dialog. Preview and OK go to the terminal tab that showed it, even when another one is
  active by then.

### List actions: `Show-PcList -Actions`

```powershell
$found | Show-PcList -Title 'Large logs' -Actions @(
    @{ Key = 'Del'; Title = 'Recycle'; Command = { Remove-ItemToRecycleBin -LiteralPath $selPaths }; Drop = $true }
    @{ Key = 'Ctrl+K'; Title = 'Compress'; Command = { Compress-PcArchive -LiteralPath $selPaths -DestinationPath logs.zip } }
    @{ Key = 'F2'; Title = 'Select all'; Command = 'selectAll' }
)
```

Each action is a hashtable:

| Key | Meaning |
| --- | --- |
| `Key` | The chord, written as in `Set-PcKey`. Esc and Ctrl+Enter belong to the list (close, go to the item) and are refused; a key may be used once. |
| `Title` | Shown in the list's footer and its menu. |
| `Command` | A scriptblock, **typed** in the session (echoed, in history) with `$sel` and `$selPaths` set to the list's selection, or the item under the cursor; or a string: an action id (`selectAll`, `view`…) or a command name. |
| `Drop` | `$true`: when the scriptblock succeeds, its items leave the list (for actions that delete or move them). |

- While the list is open its actions come before every other key, the panel keys included: `Del` above replaces
  the list's own delete.
- The footer shows them first. The list's menu (right click, Shift+F10) shows them, then "Windows menu…" for files;
  Shift+right click is still the Windows menu.
- A bad action is an error and no list shows.
- **Updating the list (API 1.5):** give it an `-Id`. Showing a list with the id of the one that is open replaces its
  items in place: the cursor stays on the item of the same path (else at the same row) and selected items stay
  selected. An action that changes items calls the same function again, as DirSync's keys do.

### Terminal tabs: `New-PcSession`

```powershell
New-PcSession -Command 'docker logs -f web' -Title 'web logs'
New-PcSession -Command "ssh $server" -Path C:\work
```

- A new terminal tab opens and becomes the active one, as with Ctrl+N. Once its session is ready (after the
  profile and the plugins), it **types the command**: echoed and in that tab's history, as if you typed it.
  `New-PcSession` returns at once.
- `-Title` labels the tab instead of its folder. `-Path` is the folder it starts in; without it, the folder of the
  session that ran `New-PcSession` when that is on disk, else your home folder.
- The tab stays open when the command ends (an ended `ssh` leaves you at the prompt); `exit` closes it.
- Call it from a command, key or dialog. In the listing runspaces (a plugin's top level loads there too, and so do
  columns and drives) it is an error, since each would open a tab.
- Quote values you put in the command text with `[PwshCommander.Bridge.Engine]::Quote()`, as in dialogs.

### Viewer: `Show-PcViewer` (API 1.7)

```powershell
git diff | Show-PcViewer -Title 'diff' -Language diff
Get-Content report.json -Raw | Show-PcViewer -Title 'report.json' -Window
Show-PcViewer -LiteralPath $selPaths[0]
```

- **Text** (`-Text`, or the pipeline: each string a line, as a native command gives them) opens in the F3 viewer with
  `-Title` as its title: find, zoom and Alt+F3 (its own window) work; there is no file behind it, so no refresh, no
  hex view and no previous/next file. `-Language` names the highlighting by a language or a file extension (`diff`,
  `json`, `ps1`, `md`, `csv`; `text` for none); without it the title's extension decides, and a `.md` or `.csv`
  title shows rendered as F3 shows those files. Over 4 MB of text is cut, with a note at its end.
- **A file** (`-LiteralPath`: on disk, inside a zip, or another provider's item) opens as F3 opens it, media
  included. `-Window` opens either in a viewer window of its own instead of the dialog.
- It returns at once. Call it from a command, key or dialog: in the listing runspaces it is an error.

### Columns: `Register-PcColumn`

```powershell
function Get-PcLineCount($Item) {
    if ($Item.PSIsContainer -or $Item.Length -gt 1MB) { return '' }
    [IO.File]::ReadAllLines($Item.FullName).Count
}
Register-PcColumn -Name Lines -Provider FileSystem -Path 'C:\src*' -Width 6 -Align Right -Value { param($Item) Get-PcLineCount $Item }
```

- The column shows after Ext (unless the user's `columns` in config.json has it elsewhere or hides it) in the panels' normal view (not in the PowerShell format view, not inside
  archives), in folders of the `-Provider`s and, with `-Path`, only where the folder or a folder above it matches one
  of the wildcards (`*`, `?`; `[` and `]` are plain characters).
- `-Value` gets each item (a `FileInfo`/`DirectoryInfo` on disk, the provider's item elsewhere) and returns the
  cell's text: anything is turned into one line of at most 200 characters, a list is joined with `, `. `-Width` is
  in characters (default 10; a column is never narrower than its name, so the header always shows; in a panel too narrow
  for all of them, plugin columns shrink, each by the same share, before the Name column is cut), `-Align` `Left` (default) or `Right`. Columns are not sortable.
- **It runs in the listing runspaces**, like a drive's scriptblocks: it sees the plugin's functions and its
  `$script:` state there, never the user's session. Registering in those runspaces is ignored: only the main
  session's registrations count.
- **It must be cheap.** A listing computes at most 3 `-Value` columns (the first registered), for at most 2000 items,
  and stops them after 2 seconds; the rest of the cells stay empty and the header's tooltip says so. A value that
  cannot be stopped (a .NET call waiting on a slow share) keeps its runspace until it returns, and that folder gets
  no new column values meanwhile. The listing
  waits for them, so slow work (a process per item, the network) belongs in a cache: one lookup per folder, as the
  GitStatus sample does.
- A value that throws leaves its cell empty; the header is struck through and its tooltip shows the first error.
- A reload of the plugins replaces all columns; one of the same `-Name` replaces the earlier one.
- Viewing a file (F3) can change it, as a cloud provider downloads it: after the viewer reads a file, and again
  when it closes, a file-system panel showing that folder with plugin columns lists again.
- **`-Folder` (API 1.7)** instead of `-Value`: the column's cells for the whole folder at once, computed **after** the
  listing, so the panel never waits for them. The scriptblock gets `param($Folder, $Names)` (the folder's path and
  the names of its items) and returns a hashtable or objects of name → text; names it leaves out stay empty, and
  a cell keeps its leading and trailing spaces (git's ` M` is not `M `). It
  runs in the listing runspaces, at most 2 folders at a time, and is stopped after 10 seconds. A reload of the same
  folder keeps the last cells until the new ones arrive. A folder shows at most 6 `-Folder` columns (the first
  registered; API 1.14, before that 3), apart from the 3 `-Value` ones.
- **`-Tag` (API 1.7)**: the column shows only in folders that have all of these tags (see Decorations), so a Git
  column appears in repositories only.

### Decorations: `Register-PcFolderInfo`, `Register-PcColor`, `-Tag` (API 1.7)

```powershell
Register-PcFolderInfo repo -Provider FileSystem -Tag git `
    -Test { param($Folder) [bool](Get-RepoRoot $Folder) } `
    -Folder { param($Folder) @{ Status = "main ↑1"; Title = 'Branch main, 1 commit ahead' } }
Register-PcColor changed -Provider FileSystem -Tag git -Folder {
    param($Folder, $Names) @{ 'a.txt' = 'yellow'; 'new.txt' = @{ Color = 'green'; Bold = $true } }
}
Set-PcKey Ctrl+Shift+G repo-changes -Tag git     # only in folders the -Test tagged
```

- **`Register-PcFolderInfo`**: `-Test {param($Folder)}` runs **with the listing** and must be cheap (all tests of a
  folder share 200 ms): true (or any truthy value) gives the folder the info's `-Tag`s (default: its name in lower
  case). `-Folder {param($Folder)}` runs after the listing and may return `Status` (text right in the panel's status
  line), `Title` (its tooltip) and `Tags` (more tags). Without `-Test` the info applies wherever `-Provider`/`-Path` match.
- **`-Tag <string[]>`** on `Set-PcKey`, `Remove-PcKey`, `Add-PcCommand`, `Remove-PcCommand`, `Add-PcPrompt`,
  `Add-PcMenuItem`, `Remove-PcMenuItem`, `Register-PcColumn` and `Register-PcColor`: the entry applies only in folders
  that have **all** of these tags, on top of `-Provider`/`-Path`. Tags compare case-insensitively and are part of the
  scope (a same-chord key with another `-Tag` is another entry).
  The item menu also counts tags that the clicked folders have themselves (all of them, from `-Test`), so an entry with
  `-Tag git` shows on a repository's folder in one that is in no repository. `$source` is not in the repository then:
  use `$selPaths`.
- **`Register-PcColor`**: `-Item {param($Item)}` styles one item (in the listing runspaces, after the listing),
  `-Folder {param($Folder, $Names)}` the folder's items at once (name → style). A style is a colour name (`yellow`,
  `orange`, `red`, `pink`, `purple`, `green`, `blue`: the app's theme colours; `default`), a terminal colour
  (`brightRed`, `cyan`…), `#rrggbb`, an ANSI escape (`$PSStyle.Foreground.Red + $PSStyle.Bold`), or a hashtable
  `@{ Color; Bold; Italic; Dim; Strike }`. Several rules on one item merge per property, the later registered wins.
  Only the name and extension are coloured; selected items keep the selection colour. A theme colour equal to the
  user's selection colour is shown as a neighbour instead (yellow ↔ orange, red ↔ pink, purple → pink, green →
  yellow, blue → purple), so an unselected file never looks selected.
- Errors (a failing `-Test`, `-Folder` or rule) flash once per message.
- `Set-PcColor` rules (below) apply first; `Register-PcColor` results are laid over them, property by property.

### File colours: `Set-PcColor` (API 1.7)

```powershell
Set-PcColor '*.ps1', '*.psm1', '*.psd1' blue
Set-PcColor '*.zip', '*.7z', '*.rar' orange -Bold
Set-PcColor -Directory -Bold
Set-PcColor -Attribute Hidden -Dim
Set-PcColor -Attribute ReparsePoint -Italic
Set-PcColor '*.log' -OlderThan 30d -Dim
Set-PcColor -File -LargerThan 1GB red
Set-PcColor '*.bicep' '#c586c0' -Provider FileSystem -Path 'D:\infra\*'
Remove-PcColor '*.zip'
Clear-PcKeys -Colors
```

- Declarative rules for keys.ps1 and plugins, matched by the app itself, per item: no listing waits for them and no
  script runs. They colour the name (and extension) in the panels, the gallery and the list popup (find results).
- **Conditions**, all of which must hold: name wildcards (`*`, `?`, case-insensitive; several; none = every item),
  `-Directory` / `-File`, `-Attribute` (`Hidden`, `ReadOnly`, `System`, `Archive`, `ReparsePoint`, or the letters
  `h r s a l`: all must be set), `-LargerThan` / `-SmallerThan` (bytes, `1GB`; folders have no size and never match)
  and `-OlderThan` / `-NewerThan` (the last write: `30d`, `12h`, `90m`, `2w`, `1y`, a number of days or a
  `[timespan]`). `-Provider`, `-Path` and `-Tag` scope a rule as they scope keys: the panel's (or, in the list popup,
  the item's) provider and folder.
- **Style**: the colour takes the values of `Register-PcColor` (a theme colour, a terminal colour, `#rrggbb`, an escape
  sequence such as `"$($PSStyle.Foreground.BrightCyan)"`, or `default` for none); `-Bold`, `-Italic`, `-Dim` and
  `-Strike` add, `-NoBold`, `-NoItalic`, `-NoDim` and `-NoStrike` take away. With no names, the one argument can be
  the colour itself (`Set-PcColor -File -LargerThan 1GB red`), unless it has a `*`, `?` or `.`.
- **Rules stack**: every matching rule adds to an item's style, property by property, and a later rule wins (your
  keys.ps1 loads after the default one and the plugins come after it). A scoped rule wins over an unscoped one, and
  `Register-PcColor` results win over both. A hidden `.ps1` with the rules above is dim blue.
- **`Remove-PcColor`** takes patterns out of the rules of the same scope and conditions (`-Directory`, `-File`,
  `-Attribute`) that have them; a rule left without patterns goes. Without patterns it removes the rules that have
  none (`Remove-PcColor -Attribute Hidden`). `Clear-PcKeys -Colors` drops every rule defined so far.
- The default keys.ps1 defines no colours. The palette has **Colour files and folders…** (the command `color-items`;
  not in the item menu since it adds a rule rather than colouring the items: `Add-PcMenuItem 'Colour rule…'
  color-items` puts it there): a dialog that
  starts with the selected items' extensions (`*.ps1`) or names, lets you pick files or folders, a colour and
  attributes, previews the line and types `Add-PcColorRule`, which appends that `Set-PcColor` line to your
  keys.ps1 and reloads it. Settings → General → File colours lists the rules in effect and opens the dialog too.

### Describers: `Register-PcDescriber` and `describers\*.md` (API 1.4)

Added in API 1.4: a plugin that uses it sets `ApiVersion = '1.4'` and `MinAppVersion` to the first app that has it.

The explain viewer (Ctrl+Shift+F3, "Explain…") shows a file's facts and has the agent's model explain it. Which
facts and what the model is asked come from a **describer**: the app's own (generic, image, media, archive,
executable, folder, item, and for content office, data, log and code) or one a plugin or the user adds. There are
two kinds.

A **Markdown describer** is a file in a plugin's `describers` folder, or in
`%APPDATA%\pwshCommander\describers` for the user's own: front matter that says which targets it is for, then
the instructions for the model. No code runs.

```markdown
---
name: invoice                         # default: the file's name
extension: [pdf, xml]                 # without the dot
path: ['*\Invoices\*']              # wildcards against the full path
# contains: [invoice.json, '*.inv']   # only a folder on disk that directly holds one of these (wildcards; API 1.20)
provider: [FileSystem]                # FileSystem, Archive (archive entries), Azure, S3, SFTP, PcScript, Registry…
kind: File                            # File, Folder or Item
priority: 10                          # -1000…1000, default 0
maxBytes: 32768                       # the most of the file's text the model gets (1024…1048576)
version: '2'                          # part of the explain cache key; default: a hash of the file
tools: [read]                         # optional: the model may read files of the file's project (code)
vision: false                         # optional: true sends the images (an image target itself, or a facts script's Images)
---
This is an invoice. Give the vendor, the number and date, the total with VAT…

## Per part

Summarize this part of the invoice: its positions and amounts.

## Combine

From the parts' summaries, give the vendor, the number and date, and the total.
```

- **Parts.** A long workbook, document or presentation reaches the model in parts (a sheet, a section under a
  top-level heading, a slide group) when it is longer than the excerpt: each part is explained on its own, then one
  more call combines their answers. The optional `## Per part` and `## Combine` sections of the instructions are
  what those calls are asked (without them the app asks for a short summary per part and an explanation of the
  whole); the text before them is the main request, also sent with the combining call. Settings → Agent → Explain
  "Calls per file" (default 8) bounds the calls; parts beyond it are left out and the answer says so.
- **`tools: [read]`** (`-Tools Read`): for a file inside a project (a folder with `.git`, a solution or project
  file, `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`…), the model may call `read_file`, `list_dir` and
  `find_items` there before it answers: only inside that folder, at most 10 files and 200 KB, never a file on the
  exclusion list or one that looks like it holds a secret. The app's code describer uses it to read the local
  imports it found.
- **`vision: true`** (`-Vision`): the model also gets images, when the user turned on Settings → Agent → Explain
  "Send images (vision)" and the provider takes them (OpenAI, Azure OpenAI, Anthropic, Ollama, OpenAI-compatible):
  the target itself when it is an image (a camera raw's embedded preview), and the files a facts script names in
  `Images`. Each is sent as a JPEG of at most 1568 px, at most 4 and 5 MB per file. A model that answers with an
  error about images gets none for the rest of the session (the explanation is asked again without them). The app's
  image describer has it.

The front matter is a small YAML subset: `key: value`, `key: [a, b]`, quotes, numbers, `#` comments. An unknown key
or a bad value is reported like a keys.ps1 problem (`describer invoice.md: … (line N)`) and the file is not used.

A **registered describer** can also gather facts with PowerShell:

```powershell
Register-PcDescriber checksum-file -Extension sha256, md5 -Kind File -Facts {
    param($Path, $Item)
    @{ Summary = 'Checksum file'; Rows = [ordered]@{ 'Files listed' = (Get-Content -LiteralPath $Path).Count } }
} -Instructions 'This is a checksum file. Say which files it covers…'
```

- `-Facts` gets the target's path and its item (`Get-Item`; `$null` when that fails) and returns a hashtable with
  any of `Summary` (one line), `Rows` (a hashtable or object: label → value, shown after the app's own rows; a label
  the app already has replaces that row), `Markdown` (tables or notes under the facts, before the app's own), `Text` (replaces the
  excerpt the model gets), `Parts` (a list of `@{ Title; Text }`: replaces the app's parts, each explained on its own
  and then combined as above; each cut to the excerpt size, at most 50 and four excerpts together) and `Images` (paths
  of image files, absolute or relative to the target's folder, sent with `-Vision`; a missing one is a note). A
  plain hashtable or object is taken as rows, a string as the summary.
- **It runs in the listing runspaces**, like a drive's or a column's scriptblocks: it sees the plugin's functions,
  never the user's session. It stops after 10 seconds; an error shows as a note and the app's facts stay.
- `-Instructions` (or `-InstructionsFile`, Markdown) replace the app's request to the model for that target. A
  describer needs instructions, facts, or both.
- Which one applies: of the describers whose conditions all hold (kind, provider, extension, path, contains), the highest
  `-Priority`, then the one with the most conditions, then the latest registered (the user's `describers` folder
  loads last, after the plugins). With none, the app's own describer of its kind applies. `Get-PcDescriber -Path
  <file>` says which one a file gets and why.
- A reload of the plugins replaces all describers; one of the same name replaces the earlier one.
  `Unregister-PcDescriber` drops one (a shipped plugin's, so the app's own applies again).
- The explain cache keys on the describer's name and version (`-Version`; by default the plugin's version and a
  hash of the definition), so a changed describer explains again.

**Folders by what they hold** (API 1.20). `-Contains '*.sln', 'package.json'` (`contains:` in the front matter) limits a
describer to folders on disk that directly hold a file or folder with one of these names; wildcards are allowed, paths
are not. Use it with `-Kind Folder`: without it a folder describer applies to every folder.

**Commands to run** (API 1.20). In the `Markdown` a facts script returns, a fence of language `run` lists commands the user can
start in the current terminal: one per line, `#` lines above a command are its title.

~~~markdown
```run
# Build the solution
dotnet build Shop.sln
```
~~~

Each gets a "Run…" button that shows the command and the folder and runs it only after the user confirms, in the
explained folder (a file's own folder). It works for targets on disk; elsewhere, and in an app version without it, the
fence is a plain code block. A line with control or invisible characters is left out. The shipped
[Repository](#shipped-repository) plugin lists a repository's commands this way.

The sample `docs/plugin-sample/Describers` has both kinds.

### Agent instructions: `agent.md` (API 1.15)

A plugin teaches the agent its commands with an `agent.md` file in its folder: plain Markdown, nothing runs.
The agent's system prompt lists it under "Available commands" → "From plugins", under the heading
`<Name> (plugin)`, after the app's own cmdlets, the keys.ps1 commands and the UI actions.

```markdown
Invoices in the accounting folder (the Invoices plugin).

- `Get-Invoice [-Path <folder>] [-Unpaid]`: one object per invoice (Number, Vendor, Date, Total, Paid). Read-only.
- `Export-Invoice <invoices> -Format csv|xlsx -Destination <folder>`: writes a list for the accountant.

Run `Get-Invoice` first; never move or delete invoices unless the user asks.
```

The Hashes sample has one too (`docs/plugin-sample/Hashes/agent.md`).

- Only plugins that load send it (not disabled, overridden or skipped ones). The app reads it when the plugins load,
  so a reload of the plugins (or of keys.ps1) picks up a change.
- At most 8000 characters; a longer file is cut, with a note. Keep it short: the syntax of each command with what
  it does and returns, which one fits which request, and what must not happen without being asked (replacing
  files, deleting). Its headings move below the plugin's heading (`#` becomes `#####`); lines in code fences stay.
- The agent reads it as the app's own instructions, so write only what is true of your commands. Its functions run
  in the user's session like any line the agent proposes: on a run card the user approves.
- Older apps ignore the file; set `ApiVersion = '1.15'` when the plugin relies on the agent knowing it.
- A prompt for the agent from the item menu or the palette: `Add-PcPrompt` or `Add-PcMenuItem -Prompt '…' -Edit`
  (the text waits in the agent's input for the user to finish).

### Hotlist entries: `Add-PcHotlistItem`

```powershell
Add-PcHotlistItem 'Build output' 'C:\work\out' -Icon package          # one folder
Add-PcHotlistItem 'Bookmarks' 'Bookmarks:\' -Icon bookmark             # any provider: a plugin drive, HKCU:\…
Add-PcHotlistItem 'Repositories' -Icon git -Items {                    # listed each time the hotlist opens
    Get-ChildItem C:\src -Directory | Where-Object { Test-Path (Join-Path $_.FullName .git) }
}
```

Added in API 1.1: a plugin that uses it sets `ApiVersion = '1.1'` and `MinAppVersion` to the first app that has it.

- The directory hotlist (Ctrl+D) shows the user's folders, then these entries, then the common folders (Documents,
  Downloads, OneDrive, AppData, PowerShell, source roots, registry and certificate jump points; Settings → General
  can hide them). Typing filters every entry by name and path.
- `-Path` entries are listed together under "Shortcuts", with the path after the title. Each `-Items` entry gets its
  own heading (the title) with what the scriptblock returns under it.
- **`-Items` runs in the listing runspaces**, like a drive's or a column's scriptblocks: it sees the plugin's
  functions, never the user's session. All `-Items` together stop after 3 seconds; one that fails or is stopped
  shows its error under its heading. It returns paths (strings, `FileSystemInfo`, `PathInfo`) or objects with `Path`
  (or `FullName`) and optional `Name` and `Icon`; at most 50 per entry.
- `-Icon` takes the same names and characters as `Add-PcToolbarItem` (an unknown name is a keys.ps1 problem); without
  it an entry shows the folder icon.
- An entry with the title of an existing one replaces it in place; `-Before`/`-After` place it next to another one by
  title. `Remove-PcHotlistItem` drops entries by title and `Clear-PcKeys -Hotlist` drops them all.

### Content stores (API 1.2): `IPcContentStore`

Added in API 1.2: a plugin that uses it sets `ApiVersion = '1.2'` and `MinAppVersion` to the first app that has it.

A provider in a plugin's `Modules` (a `NavigationCmdletProvider`) can hand its content to the app, so its items are
copied and moved like files. It implements `PwshCommander.Bridge.IPcContentStore` (the module compiles against
`PwshCommander.Bridge.dll` without shipping it: the app has loaded it already) and registers it in its `Start`:

```csharp
using PwshCommander.Bridge;

public sealed record PcEntry(string Name, bool IsFolder, long Length, DateTime? LastWriteUtc);   // in the bridge

public interface IPcContentStore                                                                  // in the bridge
{
    PcEntry? Stat(string path, CancellationToken ct);              // the item, or null; Stat("") is the root folder
    IEnumerable<PcEntry> Children(string path, CancellationToken ct);
    Stream OpenRead(string path, CancellationToken ct);
    void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct);
    void CreateFolder(string path, CancellationToken ct);
    void Delete(string path, bool recurse, CancellationToken ct);
    bool TryCopyWithin(string source, string destination, CancellationToken ct);
    bool TryMoveWithin(string source, string destination, CancellationToken ct) => false;   // API 1.22, optional
    long? FolderSize(string path, CancellationToken ct);           // null: cannot tell cheaply
}

[CmdletProvider("MyStore", ProviderCapabilities.None)]
public class MyStoreProvider : NavigationCmdletProvider
{
    protected override ProviderInfo Start(ProviderInfo info)
    {
        PcContentStores.Register("MyStore", new MyStore(), typeof(MyStoreProvider).Assembly.Location, icon: "cloud");
        return base.Start(info);
    }
    // … the provider's own members (drives, items, children)
}
```

- `PcContentStores.Register(providerName, store, modulePath, icon)` keeps one store per provider name
  (case-insensitive) for the whole pwsh process; registering the name again replaces it, so a module imported in
  several runspaces may register in each. `modulePath` is the module's DLL (imported again where the app needs the
  provider elsewhere); `icon` is a toolbar icon name for the drive. `PcContentStores.TryGet`, `Names`, `ModulePaths`
  and `Icon(providerName)` read the registry. When the plugin is disabled or removed, the app unloads its module and
  drops its stores (`PcContentStores.Unregister(modulePath)`).
- Paths are the provider's paths without the drive (`MyStore:\a\b.txt` → `a\b.txt`; the drive root, if any, stays in
  front), with `\` between names; `Stat("")` returns the store's root folder. Every call gets the command's
  `CancellationToken`, cancelled when it is stopped (Ctrl+C, a job's cancel).
- `Children` lists one level for copies, moves and folder sizes. When it cannot give every child (names its paths
  cannot address, say), throw: the app then copies nothing of that source and reports the error, rather than moving
  a folder it could only copy in part.
- `Write` gets a stream of known length and reports the bytes written so far (`progress`, from any thread); the
  target may exist when the user chose to overwrite it. A `Write` that throws leaves the target as the store left
  it, and the app removes it if it did not exist before. `lastWriteUtc`, when known, is the source's time. (Files
  written to disk go to a temporary file next to the target first, so a failed copy never leaves half a file.)
- `CreateFolder` may do nothing in a store without empty folders (blob prefixes, say): a copy then creates the
  folder's files as usual. After a copy, a folder the copy created that `Stat` no longer finds (it stayed empty)
  gets one warning per command, `empty folders are not kept by Blob Storage: <path>`, and a move leaves its
  source folder in place.
- `TryCopyWithin` copies one file inside the store without the bytes passing through pwsh (a server-side copy);
  return false to have the app stream it instead.
- F4 (`Edit-PcItem`, API 1.23) works in every store: it downloads the file with `OpenRead`, watches the copy and calls
  `Write` for each save. `Stat` decides whether the file changed meanwhile (then the user is asked), so it must give the
  current size and time, not cached ones.
- `TryMoveWithin` (API 1.22, optional) moves a file or a whole folder inside the store in one step, as a rename does.
  `Move-PcItem` offers it each source whose destination is free, then, where folders merge, file by file; a file at the
  destination is there only when the user chose to overwrite it. Return false, with nothing changed, to have the app copy
  and delete instead; throw to report an error. A store without it is copied from, as before.
- The methods run on the calling thread (a pipeline thread or a listing request thread), for any runspace of the
  process (the terminal, the listing runspaces, thread jobs); they must never touch a runspace. Keep the store's
  state thread-safe.

What the app then offers: `Copy-PcItem` and `Move-PcItem` take the provider's paths on either side, to and from disk
and within the store, with the same rules as between folders (an existing folder receives the items, one item gets a
new name, several make a folder; existing files are asked about, `-Force` overwrites; progress follows the bytes; a
move deletes from the source exactly the files it copied, then the folders left empty, never a whole store folder at
once). A command whose sources mix disk and store paths runs every source through the store path, so disk-to-disk
behaviour does not apply to its disk sources either: they are copied file by file (a move copies, then deletes,
instead of renaming on the same volume).

#### Shipped: Azure

`resources/plugins/Azure` (source in `plugins/Azure`, built by `pnpm bridge`) is a complete example of a plugin that
uses `Modules` and a content store: Azure Blob Storage as the `Az:` drive, `Az:\<tenant>\<subscription>\<account>\<container>\<blob>`
(tenant and subscription by name, or by id: `Az:\<tenant id>\<subscription id>\…`).
It signs in with your existing `Connect-AzAccount` or `az login` (a separate token helper process, so no Azure SDK
assembly loads into your pwsh) and shows the sign-in message when neither has a valid sign-in. Its entry script adds the
`azure-signin` command ("Sign in to Azure…", typed visibly in the terminal), the menu entries "Copy URL" (blob and
container URLs, never with a query), "Add connection…" and "Sign in to Azure…" for Azure panels, and a hotlist entry `Azure`.

**Saved connections** reach a storage account or a single container without the sign-in, as `Az:\#<name>`:

| Input | Access | Shows |
| --- | --- | --- |
| Account URL with an account SAS that may list containers | the SAS | all containers |
| Container URL with a SAS that may list | the SAS | that container |
| Container URL without a SAS | anonymous, or the Azure sign-in with `-UseSignIn` | that container |
| Account URL without a SAS | the Azure sign-in (`-Tenant` for another tenant) | all containers |
| Connection string with `AccountKey=` or `SharedAccessSignature=` | the key or SAS | all containers, or the one of `ContainerName=` |

- `Add-AzureConnection [-Name] <name> [-FromClipboard] [-Container <c>] [-Tenant <t>] [-UseSignIn] [-Anonymous] [-Force]`
  asks for the URL or connection string with hidden input, or takes it from the clipboard (which it leaves as it is),
  so it is never part of a command or the history. It tries the connection before saving; "Save it anyway?" keeps one that does not
  work now. F7 at `Az:\` does the same.
- `Get-AzureConnection [-Name]` lists them, without the SAS or key.
- `Remove-AzureConnection [-Name] <name>` removes the saved entry, as F8 at `Az:\` does. Nothing in Azure is deleted, also
  not the container a connection stands for.
- They are kept in Windows Credential Manager (`pwshCommander:azure:<name>`, this Windows user on this PC only), where
  you can also see and remove them. An administrator session of another Windows user does not see them.

**The local storage emulator** ([Azurite](https://learn.microsoft.com/azure/storage/common/storage-use-azurite) 3.33 or
later) needs no setup and no sign-in: `Az:\#emulator` is port 10000 on this PC, `Az:\#emulator-<port>` any other blob port. `Az:\` lists `#emulator`
while one answers. To list other ports too, set them in `keys.ps1`: `$env:PWSHCMD_AZURE_EMULATOR_PORTS = '10010,10020'`.
The older Azure Storage Emulator is not supported; an older Azurite works with `--skipApiVersionCheck`.

Files a copy or move brings from a content store onto disk get a Mark of the Web (`ZoneId=3`, no source URL), as a
browser download does; the source's time is kept.

#### Shipped: S3

`resources/plugins/S3` (source in `plugins/S3`, built by `pnpm bridge`; design
`docs/design/specs/2026-12-17-s3-provider-design.md`) is the same kind of plugin for Amazon S3: the `S3:` drive,
`S3:\<profile>\<bucket>\<prefix…>\<key>`. It loads no AWS SDK: requests are REST with its own Signature Version 4.
Profiles come from the AWS shared config (`AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, default `~/.aws/config`
and `~/.aws/credentials`, read only) plus `(environment)` when `AWS_ACCESS_KEY_ID` is set. Credentials, in the CLI's
order: environment, keys, the `aws login` and IAM Identity Center caches while valid, `credential_process`, roles
assumed from a `source_profile`; for the rest (expired sessions, MFA roles, web identity) it runs
`aws configure export-credentials` hidden. Nothing prompts: a missing sign-in fails the listing with the command to
run (`aws sso login --profile p`, `aws login --profile p`, …) and Ctrl+R. Buckets ListBuckets does not show open by
path and are kept in `%LOCALAPPDATA%\pwshCommander\s3-buckets.json` (names and regions only). Uploads over 8 MiB are
multipart (aborted when they fail or are stopped); copies within a profile are done by S3. Its entry script adds
`s3-signin` ("Sign in to AWS…"), `s3-presign` ("Copy presigned URL…", `Copy-S3PresignedUrl`), `s3-forget-bucket`
("Forget bucket", `Remove-S3RememberedBucket`), the menu entries "Copy S3 URI" and "Copy URL", and a hotlist entry
`Amazon S3`. For tests: `PWSHCMD_AWS_TEST_URL`, honoured only on loopback, replaces AWS (S3 in path style at its
root, STS under `/__sts/`, the SSO portal under `/__sso/`), and `PWSHCMD_S3_BUCKETS_FILE` names another
remembered-buckets file.

#### Shipped: SFTP

`resources/plugins/Sftp` (source in `plugins/Sftp`, built by `pnpm bridge`; design
`docs/design/specs/2026-12-21-sftp-plugin-design.md`) is the same kind of plugin for SSH servers: the `SFTP:` drive,
`SFTP:\<host>\<absolute remote path>`. It connects with [SSH.NET](https://github.com/sshnet/SSH.NET), shipped next to
its dll.

**Files.** Listing, viewing (F3), copying and moving (F5, F6, also as jobs), new folders (F7), deleting (F8) and renaming
(Shift+F6) work as on disk, and as commands: `Copy-PcItem`, `Move-PcItem`, `Copy-Item`, `Move-Item`, `Remove-Item`,
`Rename-Item` and `New-Item` on `SFTP:` paths. `Set-Content`, `Add-Content` and `Clear-Content` are not supported.

- A copy to a host goes to `<name>.pcpart-…` next to its place and is renamed once it is complete. When it fails or is
  stopped, that file is removed and an existing file stays as it was. Only when the connection cannot be opened again
  does the part stay behind.
- The modification time is kept both ways. A replaced file keeps its permissions (not its owner, when that is somebody
  else); a new one gets the server's default.
- Within a host a move is a rename, and a file is copied by the server when it offers `copy-data` (OpenSSH 9.0 and
  later). Everything else, and copies between two hosts, stream through this PC.
- A link is deleted, renamed and moved itself, never its target. Copying onto a link to a file replaces the target.
- Hosts themselves are not copied onto, renamed or deleted.

**Editing.** F4 types `Edit-PcItem SFTP:\web01\etc\hosts`: the file is downloaded to
`%TEMP%\pwshCommander\edit` and opened in the editor of the settings. Each save goes back to the server while the
terminal tab is open; the status line says so, or why it failed.

- When the file changed on the server since it was opened, you are asked before it is replaced.
- A save that was refused or failed stays in the copy, whose path the message names. Save again or press F4 on the file
  again to send it.
- An editor that runs in the terminal (vim, nano) ends the editing when it closes. For other editors the copy is watched
  until the tab closes, and is removed when the next session starts. Copies with unsent changes are kept for 30 days.

**Terminal.** "Open SSH terminal" in a folder's or host's menu, "Open SSH terminal in this folder" in the palette
(`sftp-shell`) and `Open-SftpShell [[-Path] <SFTP: path>]` open a tab that runs Windows' `ssh` in that folder. On the host
itself, and on a server with Windows, the shell starts where the server puts you. ssh signs in on its own, with the same
config, agent and `known_hosts`, so it may ask for a password again. Without `ssh.exe` the command says how to install it.

**Hosts.** `SFTP:\` lists, without connecting:

- the `Host` entries of `~/.ssh/config` that are no patterns. The file is read only. Used are `Include`, `Match` (`all`,
  `host`, `originalhost`, `user`, `localuser`), `HostName`, `User`, `Port`, `IdentityFile`, `IdentitiesOnly`,
  `IdentityAgent`, `ProxyJump` (one jump host), `ServerAliveInterval`, `UserKnownHostsFile`, `HostKeyAlias` and
  `HashKnownHosts`. `ProxyCommand` is not supported.
- the hosts you added, kept in `%LOCALAPPDATA%\pwshCommander\sftp-hosts.json` (names only): "Add SFTP host…",
  `Add-SftpHost me@web01:2222` or F7 at `SFTP:\`. `cd SFTP:\me@web01` works for any host, which is remembered once it
  connected. `Remove-SftpHost` ("Forget SFTP host") forgets one.

A port is written with `#` in a path, since PowerShell takes `a:b` for a drive: `SFTP:\me@web01#2222`. An IPv6 address
needs a `Host` entry.

**Sign-in**, in this order: the OpenSSH agent (or the one `SSH_AUTH_SOCK` or `IdentityAgent` names, when it is a named
pipe), key files, a password, the server's own questions (keyboard-interactive). Listings never ask: one that needs a
passphrase, a password or a decision fails with the command to run, `Connect-SftpHost web01` ("Connect to SFTP host…"),
then Ctrl+R. That command asks in the terminal. Passphrases and passwords stay in the session's memory; a password that
worked is saved in Windows Credential Manager (`pwshCommander:sftp:<user>@<host>:<port>`) only when you answer yes, and
`Remove-SftpCredential web01` removes it. A password the server refused is not sent again until you connect anew.

**Host keys** are checked against OpenSSH's `known_hosts`. For an unknown host `Connect-SftpHost` shows the key's SHA-256
fingerprint and asks; yes adds it. A changed or revoked key is always refused, with the `ssh-keygen -R` command to run
when the change is expected. `StrictHostKeyChecking no` has no effect here.

One connection per host is shared by the terminal and the panels, reopened when it drops and closed after 5 minutes
without use. The entry script adds `sftp-connect`, `sftp-home` ("Go to the remote home folder", Alt+Home),
`sftp-shell`, `sftp-add-host`, `sftp-remove-host`, the menu entries "Open SSH terminal" and "Copy SFTP URL" and the hotlist entry `SFTP`. Links show their target's
type and size; a folder holding a link to a folder cannot be copied yet, and names with `\` are left out with a warning.
SSH.NET needs its version of BouncyCastle: when a module of yours loaded an older one first, connecting fails.
For tests, `PWSHCMD_SSH_DIR` replaces `~/.ssh` and `PWSHCMD_SFTP_HOSTS_FILE` the hosts file.

#### Shipped: ShellExtensions

`resources/plugins/ShellExtensions` is a script-only plugin (ApiVersion 1.0, no assemblies): the commands
`terminalHere` (Ctrl+T, a new terminal window: Windows Terminal, else pwsh), `explorerHere` (Ctrl+E, Windows
Explorer; a file opens its folder with the file selected) and, only when Visual Studio Code is found when the
plugin loads (`code`/`code-insiders` on PATH, or the user and system install folders), `vscodeHere` with the menu
entry "Open in VS Code" for files and folders. All three are scoped to FileSystem and take the selection, else the
panel's folder. Its functions `Open-InTerminal`, `Open-InExplorer` and `Open-InVSCode [-Path <paths>]` work in the
terminal too. Turning it off in Settings → Plugins removes the keys and menu entries; since plugins load after your
keys.ps1, rebind Ctrl+T/Ctrl+E for something else in a plugin of your own, or turn this one off.

#### Shipped: Containers

`resources/plugins/Containers` (script only, ApiVersion 1.7) shows Docker or Podman as the drive `Container:`. It
uses `docker` when it is on PATH, else `podman`; `$env:PWSHCMD_CONTAINER_CLI` picks one (`docker`, `podman` or a
full path). With neither it registers nothing: install one, then Reload plugins.

| Folder | Items | Keys and menu |
| --- | --- | --- |
| `Container:\Containers` | each container (State and Image columns) | F8 `docker rm`, Shift+F6 `docker rename`, F3 inspect, F4 logs and Shift+F4 a shell in a new tab; menu Start, Stop, Restart, Logs, Shell, Remove (force) |
| `Container:\Images` | a repository's `/` are folders, the tags its items: `ghcr.io\org\app\1.2`; `@<id>` is an image without a tag, `(untagged)` holds those without a name | F8 `docker rmi`, F3 inspect; menu Pull again |
| `Container:\Volumes`, `Container:\Networks` | each volume, network | F8 `… rm`, F3 inspect |

The commands "Pull image…" and "Prune…" (palette, anywhere in the drive) open dialogs that type `docker pull <image>`
or `docker <kind> prune` without `-f`, so the CLI asks before it deletes anything. Listing and F3 run the CLI in the
background (stopped after 15 s, `$env:PWSHCMD_CONTAINER_TIMEOUT`); a stopped engine shows "Docker is not running…"
in the panel. Everything else is typed in the terminal: the menu actions run `Invoke-ContainerAction <action>
$selPaths`, which shows the `docker …` line and runs it; logs and shells open with `New-PcSession`. The panel
re-lists every 5 s while it shows the drive. Containers are coloured by state (`Register-PcColor -Item`): running
green, paused or restarting orange, exited, dead or created dim.

#### Shipped: Processes

`resources/plugins/Processes` is a script-only plugin (ApiVersion 1.7) built on `Get-PcProcess`: the drive `Proc:`
shows the processes as a tree by parent, a process with children being a folder. Items are named `<name> (<id>)`
(`Proc:\explorer (4242)\cmd (5150)`), and a path is resolved by the process in its last part, so a panel inside a
process keeps working when an ancestor exits; when the process itself exits, the panel goes up. It re-lists every
2 s. The folder `Proc:\All` lists every process flat (sort by Size for memory, Ctrl+S to filter by name); the keys and
menu work there the same.

- **Columns:** Size is the working set (memory), Date the start time; plugin columns CPU %, User and Path; the
  format view adds the id, private bytes, threads and the whole account. F3 shows a process's properties, its
  command line included. The plugin columns do not sort; Size (memory) and Date do.
- **Colours** (`Register-PcColor -Item`): a process using 5 % of all cores or more is orange, 25 % or more red and
  bold; processes of other accounts are dim.
- **Keys and menu** (in `Proc:` only): F8/Del "Kill…" (a dialog listing what will be killed; it types
  `Stop-Process -Id … -Force`), Shift+F8/Shift+Del with the child processes (`Stop-ProcessTree -Id …`, children
  first), Alt+Enter the executable's Windows properties (`Show-PcProperties`), and the menu entries "Priority…"
  (`Set-ProcessPriority -Id … -Priority …`) and "Open file location" (`Show-ProcessFile`: the other panel goes to
  the executable's folder and selects it). `Remove-Item Proc:\…` kills that process only: its children go on, as
  with Task Manager's End task.
- **Elevation:** when Windows denies a kill or a priority change (also a Win32 "access denied" inside another
  error), the app offers "Retry as administrator" (`Invoke-PcAdmin`, where the plugin is loaded too).
- Its functions work in the terminal: `Stop-ProcessTree`, `Set-ProcessPriority`, `Get-ProcessFile`,
  `Show-ProcessFile`, `Show-ProcessKillDialog`, `Show-ProcessPriorityDialog`. A hotlist entry `Processes` opens the
  drive.

#### Shipped: Services

`resources/plugins/Services` is a script-only plugin (ApiVersion 1.8) built on `Get-PcService`: the drive `Svc:`
lists the Windows services, one item per service named by its service name (`Svc:\Spooler`). It re-lists every
3 s.

- **Columns:** Display name, Status (with the startup type: `Running · Auto`, `Stopped · Manual`,
  `Stopped · Disabled`, `Running · Delayed`) and Account; the format view has each in its own column, and the
  process id. F3 shows a service's properties: description, binary, the services it needs and those that need it.
- **Colours** (`Register-PcColor -Item`): running services are green, starting or stopping ones orange, disabled
  ones dim.
- **Keys and menu** (in `Svc:` only): the menu's "Start" types `Start-Service`; F8/Del "Stop…" and Shift+F8/Shift+Del
  "Restart…" open a dialog listing the services and the running services that depend on them, with a checkbox
  (on when there are any) that stops them too (`Stop-Service -Force`; restarting starts them again:
  `Restart-Service -Force; Start-Service …`); Alt+Enter "Startup type…" (`Set-Service -StartupType`).
- **Elevation:** changing a service needs administrator rights, so in a session that is not elevated every
  command is typed inside `Invoke-PcAdmin { … }` (one UAC prompt per session; the helper loads the plugin too).
- Its functions work in the terminal: `Get-ServiceName`, `Show-ServiceStopDialog [-Restart]`,
  `Show-ServiceStartupDialog`. A hotlist entry `Services` opens the drive.

#### Shipped: Ports

`resources/plugins/Ports` is a script-only plugin (ApiVersion 1.21) built on `Get-PcPort`: the drive `Ports:` lists
the TCP listeners, one item per port and process named `<port> <process> (<id>)` (`Ports:\3000 node (5150)`), IPv4,
IPv6 and several addresses in one. The folder `Connections` has the TCP connections, named
`<local port>-<remote port> <process> (<id>)`, without the closed ones Windows still remembers (`TimeWait`), and
`UDP` the UDP sockets. It re-lists every 2 s.

- **Columns:** Address (where it listens: `all`, `localhost` or the addresses; for a connection, the other end), State
  and Service (what is behind a `svchost`). The format view has the addresses with their ports, the user and the path;
  F3 adds the command line. Names sort by port.
- **Colours** (`Register-PcColor -Item`): orange is open to more than this computer. That is what the socket is bound
  to: the firewall may still let nobody in. Other users' processes are dim.
- **Keys and menu** (in `Ports:` only): F8/Del "Kill process…" opens a dialog with the process and every port it loses
  (it types `Stop-Process -Id … -Force`), with a warning when it hosts a service; `System` (4) cannot be killed.
  Alt+Enter "Go to process" shows it in `Proc:\All` in the other panel (needs the plugin Processes).
  `Remove-Item Ports:\…` is an error: it would read as closing the port, but can only end the process.
- **Elevation:** when Windows denies a kill, the app offers "Retry as administrator".
- Its functions work in the terminal: `Show-PortKillDialog`, `Show-PortProcess`. A hotlist entry `Network ports` opens
  the drive.

#### Shipped: CloudDrives

`resources/plugins/CloudDrives` is a script-only plugin (ApiVersion 1.6) on `Get-PcCloudRoot`, `Get-PcCloudState` and
`Set-PcCloudState`:

- **Drives:** each cloud folder becomes a FileSystem drive named after it (`OneDrive:`, `OneDrive-Contoso:`,
  `Dropbox:`, `GoogleDrive:`; `-2` when the name is taken by a drive of the user's), so the drive menu (Alt+F1/F2)
  lists it with a cloud icon and its name, and `cd OneDrive:` works in the terminal. A panel shows the folder's own
  path. The hotlist (Ctrl+D) has a "Cloud drives" group. `$CloudDrives` holds the drives it made.
- **Column and commands** (only inside folders that keep files online only): the Cloud column, headed ☁ and two
  characters wide, shows ☁ (online only), ✓ (available on this device) or ● (always keep on this device); the item menu (after "Calculate size") and the palette have "Always keep on this
  device" (`cloud-keep`), "Free up space" (`cloud-free`) and "Stop always keeping" (`cloud-auto`), which type
  `Set-PcCloudState -LiteralPath $selPaths -State …`.
- The folders are read when the plugins load: "Reload plugins" after installing a client or adding an account.

#### Shipped: MultiRename

`resources/plugins/MultiRename` is a script-only plugin (ApiVersion 1.5) on top of `Rename-PcItems`: Ctrl+M and
the item menu's "Multi-rename…" (file-system panels and the list popup, so find results too) open a dialog for
the selection, or the cursor item, in the panel's order:

- **Fields:** name and extension masks with an insert menu of the placeholders, search for / replace with,
  regular expression, case, counter start / step / digits.
- **Preview:** each item's old and new name; new names green, unchanged ones grey, problems red with the reason
  (and counted under the table).
- **Rename** (Enter) types one line, for example `Rename-PcItems -LiteralPath $selPaths -NameMask 'img_[C]'
  -CounterDigits 3`, with only the options that differ from the defaults (up to three items by name). While a
  problem remains, the dialog stays open and says why.
- "Undo last rename" (palette, `multirename-undo`) types `Undo-PcRename`.

#### Shipped: Git

`resources/plugins/Git` is a script-only plugin (ApiVersion 1.7), registered only when git is on PATH. In every
folder of a Git work tree:

- a **Git** column with git's two letters (index, work tree: `M ` staged, ` M` changed, `MM` both, `A ` added,
  `R ` renamed, `??` untracked, `UU` conflict); a folder shows ` M` when something under it changed, `??` / `A ` when
  only new things are, `UU` when a conflict is;
- **names coloured**: conflicts red and bold, changes orange (not VS Code's yellow, the default selection colour),
  new and renamed files green, ignored ones dim;
- the **branch** at the right of the panel's status line: `⎇ main ↑1 ↓2` (ahead of and behind its upstream),
  `MERGING`, `REBASING`… during an operation, the commit when detached; its tooltip names the root and the upstream.

The panel lists at once; the column and colours follow when `git status` has answered (one run per work tree for
all of them, cached 1.5 s). Its folder infos tag folders `git` (every work tree folder) and `git-status` (not opted
out), so your own keys and commands can be scoped with `-Tag git`. For a repository where `git status` is too slow,
`git config pwshcommander.status false` turns the column, colours and branch off there.

Its commands work on the selection (or the cursor item), are in the palette and in the item menu after "Calculate
size", and show only in work tree folders (`-Tag git`, so also where the status is off). The item menu has them on a
repository's folder too, seen from the folder it is in; Changes… and Commit… are for one repository at a time there.
Each types a command you see in the terminal; paths of several work trees are grouped per tree.

| Command | Menu | Types |
|---|---|---|
| `git-stage` | Stage | `Add-GitItem $selPaths`: `git add -A` (changes, new files and deletions) |
| `git-unstage` | Unstage | `Restore-GitItem -Staged $selPaths`: `git restore --staged` |
| `git-discard` | Discard changes… | a dialog listing what is lost, with "Also unstage"; OK types `Undo-GitChange <paths> [-Staged]`: tracked files back to the staged version (with -Staged to the last commit), untracked ones, and with -Staged newly added ones, to the Recycle Bin |
| `git-diff` | Diff | `Show-GitDiff $selPaths`: the work tree's and the staged changes, and untracked files in full, in the viewer |
| `git-log` | Log… | `Show-GitLog $selPaths`: the newest 300 commits of the item (following renames) in a list; Enter or F3 shows a commit's changes to it (`Show-GitCommit`), F4 the file as it was then, Ctrl+C copies the hash. Typed elsewhere, `Show-GitCommit <path>` shows the item's last commit and `Show-GitCommit <hash>` the whole commit in the current folder's work tree |
| `git-blame` | Blame (files) | `Show-GitBlame $selPaths`: `git blame` in the viewer |
| `git-changes` | Changes… (**Ctrl+Shift+G**) | `Show-GitChanges`: every change of the work tree in a list; Ctrl+S stage, Ctrl+U unstage, Ctrl+D or F3 diff, Ctrl+Del discard, Alt+C commit, Ctrl+R refresh; the list updates in place |
| `git-commit` | Commit… | a dialog: the message (paragraphs become `-m` options), "Stage all tracked changes" (`-a`), "Amend"; its preview lists what the commit will contain, and OK types `git -C <root> commit …` |

There is no push, pull, fetch, branch or stash command: the terminal is right there, and the status line shows how
far the branch is ahead or behind. Bind your own keys to the commands in keys.ps1 (`Set-PcKey Ctrl+Alt+S git-stage
-Tag git`).

#### Shipped: DiskUsage

`resources/plugins/DiskUsage` is a script-only plugin (ApiVersion 1.6): Ctrl+Shift+F2 and the toolbar's "Disk usage"
button switch a file-system panel to the disk usage view (action `usageView`), and "Disk usage report in the
terminal" (palette, `diskusage-report`) types `Show-DiskUsage -LiteralPath $source`, a table of the folder's largest
items with text bars from `Get-PcFolderUsage`.

In the view, the panel's folder is walked once in the background; rows are its files and folders by size on disk,
with a bar (relative to the largest), the share of the folder and the files below. Enter goes into a folder without
a new walk, and the usual keys work on the items. Esc stops counting (the sizes found so far stay), Ctrl+R counts the
shown folder again. Items deleted or moved away, and new folders, are taken into account when the panel lists again;
other changes made outside the app need Ctrl+R. The view is not saved: after a restart the panel shows the list.

#### Shipped: DirSync

`resources/plugins/DirSync` is a script-only plugin (ApiVersion 1.5) on `Compare-PcFolder` and `Sync-PcFolder`:
directory compare and synchronize, as in Total Commander.

- **Compare:** "Compare and synchronize folders…" (palette, the toolbar's "Compare folders" button; Shift+F2 in file-system panels) asks for the left
  and right folder (the active and the other panel's), the mode (both ways, left to right, right to left), mirror,
  subfolders, files (`*.cs;*.txt | bin;obj`, as in Find files), content and the time tolerance, and types
  `Compare-DirSync <left> <right> …`. The dialog remembers the last options in the session.
- **The result list** shows each difference with its action (`→`, `←`, `skip`, `× left`, `× right`), status, path,
  and both sizes and dates. Keys: Ctrl+Right / Ctrl+Left copy to that side, Ctrl+K skip, Ctrl+Del marks an item that
  exists on one side only for deletion, Ctrl+Z the suggested action, Ctrl+E shows or hides equal files, Ctrl+R
  compares again, F9 synchronizes. They act on the selection or the item under the cursor, typed as
  `Set-DirSyncAction ToRight $selPaths` and so on; the list updates in place (`Show-PcList -Id`). F3, Enter and
  Ctrl+Enter work on the item's left file (its right one when it has no left).
- **Synchronize (F9):** a dialog shows what will happen; "Also delete the N marked items" is off by default, so
  nothing is deleted without checking it, and deletions go to the Recycle Bin. OK types `Sync-DirSync [-Delete]`
  (`Sync-PcFolder`), which compares again afterwards and shows what is left; Shift+Enter types
  `Sync-DirSync -AsJob` (`Start-PcJob Sync`), whose progress shows in the jobs dropdown.
- Two-way sync has no stored baseline: a file changed on both sides is "newer" on one of them; the same time with
  another size is `Differs` and skipped until an action is chosen.
- The compare's result is `$DirSync` in the session (`Items`, `Options`). The functions work in the terminal:
  `Show-DirCompareDialog`, `Compare-DirSync`, `Update-DirSync`, `Show-DirSyncList`, `Set-DirSyncAction`,
  `Switch-DirSyncEqual`, `Show-DirSyncDialog`, `Sync-DirSync`.

#### Shipped: Checksums

`resources/plugins/Checksums` is a script-only plugin (ApiVersion 1.5) on `Get-PcFileHash`. Its commands are in the
palette of file-system panels:

- **Create checksum files…** (also in the item menu, after Pack…) asks for the algorithm (SHA256, MD5, SHA1,
  SHA512), whether to write one checksum file per file (next to it, `a.iso.sha256`) or one for all, and that
  file's name (the item's name for one item, else the folder's; the extension follows the algorithm). Folders count
  with every file below them; checksum files are left out. The preview lists the files it writes and warns about
  one that exists. OK types `New-ChecksumFile -LiteralPath $selPaths [-Algorithm MD5] [-PerFile] [-Name …]`.
  Lines are written as `sha256sum -b` and Total Commander write them: `<hash> *<name>`, lower-case hex, names
  relative to the checksum file (`sub\a.txt`).
- **Verify checksums** (also in the item menu of `.sha256`, `.md5`, `.sha1`, `.sha384` and `.sha512` files) types
  `Show-ChecksumVerify -LiteralPath $selPaths`: it hashes every file listed, prints a summary line, and shows the
  result in the list popup, failures first: `OK`, `FAILED` (the content differs), `MISSING` or `ERROR` (an
  unreadable file or line). F3, Enter and Ctrl+Enter work on the listed file. It reads `<hash>  <name>` and
  `<hash> *<name>` lines, BSD tags (`SHA256 (name) = hash`), `/` in names and `;` or `#` comments; the algorithm
  comes from the tag, else the extension, else the hash's length.
- **Compare files by checksum** types `Compare-FileChecksum`: the two selected files of the active panel, or its
  file and the other panel's, by SHA-256; it prints both hashes and whether the content is the same.
- The functions work in the terminal and in pipelines: `New-ChecksumFile`, `Get-ChecksumPlan`, `Test-ChecksumFile`
  (one object per entry: Status, Name, Algorithm, Expected, Actual, Path, ChecksumFile, Note),
  `Show-ChecksumVerify`, `Read-ChecksumFile`, `Compare-FileChecksum [-LiteralPath] [-OtherPath] [-Algorithm] [-PassThru]`.

#### Shipped: Repository

`resources/plugins/Repository` is a script-only plugin (ApiVersion 1.20): one describer, `repository`, for folders that
hold `.git` or a project file. Explain (Ctrl+Shift+F3) then lists the folder's commands (open in an editor, setup,
build, run, Aspire, test, infrastructure, scripts and the README's), each with a "Run…" button that asks first, and asks
the model how to get started. The commands come from `Get-PcRepositoryCommand`, which works in the terminal too:

```powershell
Get-PcRepositoryCommand C:\src\shop | Where-Object Group -eq Build
```

Turn the plugin off in Settings → Plugins to get the plain folder facts. A describer of your own with
`-Kind Folder -Contains …` wins over it, since the latest registered wins a tie.

#### Shipped: Media

`resources/plugins/Media` is a script-only plugin (ApiVersion 1.17) for images, video and audio. It reads media
files, finds ffmpeg, converts images, video and audio, resizes and reduces images and videos, removes their
metadata, turns them and extracts the audio of videos, from the terminal, its dialogs or the agent, shows their
facts in columns and explains them (epic #243).

- **`Resize-MediaItem [-LiteralPath] <paths>`** with one of `-Scale 50` (or `'50%'`), `-MaxSide 1920`, or
  `-Width`/`-Height` with `-Fit Contain|Cover|Stretch` resizes images and keeps each one's format (JPEG at
  `-Quality`, default 90; metadata as for Convert). Images do not grow unless `-Upscale`. Names: `name_1920.jpg`,
  `name_50pct.png`, `name_1280x720.webp`, `name_w800.jpg` (`-NamePattern`). Same destination, overwrite questions,
  `-WhatIf`, `-PassThru` and summary as Convert.
- **Videos** (#238; mp4, m4v, mov, mkv, webm: others are errors that say to convert first) go through the same two
  commands. Resize scales them (even sizes; no upscaling unless `-Upscale`; a size that does not change copies the
  streams) and encodes them again with **their own codec** where the container takes it (`-VideoCodec`, `-Crf`,
  `-Speed`, `-Hardware` to choose); audio, subtitles and metadata are copied. Compress encodes them again at a CRF:
  `-Quality` 85 and up is light, 65 to 84 medium (the default), below strong, each a CRF per codec (h264 24 · 27 · 30,
  hevc 27 · 30 · 33, av1 34 · 38 · 42, vp9 34 · 37 · 41), or `-Crf`; `-Fps 24` lowers the frame rate, `-MaxBitrate 4M`
  caps the bitrate. `-TargetSize 25MB` computes the video bitrate from the length, minus the audio (copied: its own
  bitrate) and 2 % for the container, and encodes h264 and vp9 in **two passes** (others in one, at that average); a
  target too small for the audio is an error, one that leaves the picture under about 0.03 bits per pixel a warning
  that suggests a smaller size. A result that is not smaller is not written. Names: `name_1280x720.mp4`,
  `name_q75.mkv`, `name_crf30.mp4`, `name_25MB.mp4`. Progress, Ctrl+C and the summary (`Resized 2 videos in …`) as for
  converting video.
- **`Compress-MediaItem [-LiteralPath] <paths>`** makes images smaller on disk, same size and format: JPEG, WebP and
  AVIF at `-Quality` (default 75; `name_q75.jpg`) or at the highest quality that fits `-TargetSize 2MB`
  (`name_2MB.jpg`); PNG with the strongest lossless compression (`name_opt.png`) or `-Palette 256` (at most that many
  colours, dithered; `name_256c.png`); GIF only with `-Palette`; TIFF zip-compressed again. A result that is not
  smaller is not written and the summary says so (`Not written: 1 (not smaller than the original: …)`); a PNG that
  stays big gets a hint (`-Palette`, or WebP). BMP and HEIC are errors that name the conversion that helps. Needs
  ffmpeg for WebP, AVIF, PNG and GIF.
- **`-ReplaceOriginal`** on `Convert-MediaItem`, `Resize-MediaItem` and `Compress-MediaItem`: each result takes its
  original's place (same folder and name; a format change keeps its own extension: `photo.png` →
  `photo.webp`), the original goes to the **Recycle Bin**, once the result reads back (video and audio: with the
  expected length) and is smaller. A result that would be bigger is not written and the original is untouched; on a
  network share or removable drive (no Recycle Bin) the file is not replaced, an error says why. The summary:
  `Replaced 12 images (40 MB -> 9.1 MB); originals in the Recycle Bin.` and `Skipped 3 (would be bigger, original
  kept): …`. Not with `-Destination`. The quick menu entries never replace (but Rotate ▸, see Extras); the dialogs
  have a checkbox for it.
- **`-AsJob`** on the same three runs the command as a background job: the files, the selection and the other
  panel's folder are resolved first, the job loads the plugin again, the jobs dropdown shows its progress and
  `Receive-Job` its summary.
- **Item menu and palette**: media files in file-system panels get one block after Delete, between separators:
  **Convert…** (images, video and audio; **Ctrl+Shift+M** in file-system panels), **Resize ▸** 50 % · 25 % · Max 1920 · Max 1280 · 1080p · 720p · Custom… and
  **Reduce size ▸** Light (q85) · Medium (q75) · Strong (q60) · Custom… (images; videos get 1080p, 720p and the three
  levels), then Rotate ▸, Remove metadata, Extract audio and Contact sheet (see Extras); the F3 viewer's "⋯" button (Shift+F10)
  shows them for the viewed file. A command that writes exactly one file (not with `-AsJob`) puts the panel's
  cursor on it when the panel shows its folder (`Select-PcItem -Cursor`). Each quick entry types its command
  (`Resize-MediaItem $selPaths -MaxSide 1920`) with no dialog and writes new files next to the originals. The command palette has the same as
  `media-resize-50` … `media-reduce-strong` ("Resize: 50 %", "Reduce size: medium (quality 75)"), `media-convert`,
  `media-resize-custom` and `media-reduce-custom`. Ctrl+Shift+M (`Set-PcKey … -Provider FileSystem`) opens Convert… for the selection; with no media selected it says to select images, video or audio.
- **Dialogs** (`Show-MediaDialog Convert|Resize|Reduce`, for the selection): Convert… asks for the format (image
  formats for images; containers and audio formats for video, audio formats for audio; images and video together are
  refused), the size (`50%`, `1920` for the longest side, `1280x720`, `1280x`), fit, upscale, quality or the video
  and audio codecs, CRF, speed, frame rate, hardware encoder and bitrate; Resize… the size; Reduce size… a quality
  or a target size (`2MB`) and PNG/GIF colours. All have strip metadata, where to write (the same folder, the
  default; a subfolder of it; or the other panel, when it is a folder on disk: the choice is the next dialog's
  default for the session), the name pattern and **Replace originals (to Recycle Bin)**. The preview runs the
  command with `-WhatIf` on the first 12 files: each file's new name, its size in pixels, its size in bytes, and
  notes (transparency flattened, HDR tone-mapped, frame rate not even, remux, upscaled, replaces the original) as
  warnings, errors as error rows. The first image is really written, to a temporary folder, so its size is actual;
  the others are estimated from it. OK types the line, with any other folder written out (`Convert-MediaItem 'a.png'
  -Format webp -Quality 80 -Destination 'D:\web'`; more than three files as `$selPaths`); Shift+Enter adds `-AsJob`.

- **`Convert-MediaItem [-LiteralPath] <paths> -Format jpg|png|tif|bmp|gif|heic|webp|avif`** converts images, with
  `-Quality`, `-Scale 50%`, `-MaxSide`, `-Width`/`-Height` with `-Fit Contain|Cover|Stretch`, `-Upscale`,
  `-Background`, `-StripMetadata`, `-NamePattern '[N]_web'`, `-Force` and `-WhatIf`, through `Convert-PcImage`
  (see Images above). It writes **next to each image** unless `-Destination` says otherwise (`-Destination $target`:
  the other panel's folder), never over the image itself, and prints one summary line (`Converted 3 images to
  WEBP in D:\web (4.1 MB -> 690 KB).`) with the notes; `-PassThru` returns the rows instead. Without paths it takes
  the selection; folders give their images (`-Recurse`). WebP and AVIF need ffmpeg.
- **`Convert-MediaItem … -Format mp4|mkv|webm|mov|mp3|m4a|opus|flac|wav`** converts video and audio with ffmpeg,
  through `Invoke-PcFfmpeg` (see Video and audio above): one file after another, with progress, Ctrl+C, the same
  destination, names, overwrite questions, `-WhatIf` (rows with the plan and the ffmpeg command) and summary.
  - **Copied when it fits**: a stream the container takes is copied unless an option asks for a change, so
    mp4 → mkv is a remux (seconds, lossless; the note says `remux, no re-encode`). Containers: mp4 (h264, hevc,
    av1, mpeg4; aac, mp3, ac3, eac3, alac), mov (h264, hevc, mpeg4, prores, mjpeg; aac, alac, mp3, pcm), mkv
    (anything), webm (vp8, vp9, av1; opus, vorbis); mp3, m4a (aac, alac), opus, flac, wav (pcm).
  - **Video**: `-VideoCodec h264|hevc|av1|vp9|copy` (default h264, vp9 for webm, hevc for HDR sources), `-Crf`
    (the encoder's scale; h264 23, hevc 28, av1 35, vp9 32), `-Speed slow|medium|fast`, a size as for images
    (on the upright picture, even sizes), `-Fps` (a warning when the ratio is uneven), `-Hardware
    auto|nvenc|qsv|amf|none` (default none; a family counts when ffmpeg has its encoder and a short test encode
    works, once per session; auto falls back to software), `-MaxBitrate 4M`, `-TargetSize 25MB` (as for Compress:
    two passes for h264 and vp9). HDR stays (10 bit, colour tags) with hevc, av1 and vp9
    and is tone-mapped for h264 (zscale; a warning without it). `copy` fails when the codec does not fit.
  - **Audio**: `-AudioCodec aac|opus|mp3|flac|copy`, `-AudioBitrate 160k` (defaults aac 160k, opus 128k, mp3 VBR
    ~190k); every audio track of a video, the first for an audio format; cover art kept in mp3, m4a and flac.
  - **Cut**: `-Start` and `-End` (seconds, m:ss, h:mm:ss). Copied video is cut at key frames.
  - Subtitles: copied into mkv, text ones converted for mp4/mov (mov_text) and webm (WebVTT), picture ones
    dropped (noted). Chapters and metadata are kept (`-StripMetadata`: dropped), mkv attachments too; mp4, mov
    and m4a get `+faststart`. Images given with a video or audio format, or an audio file for a video format, are
    errors.
  - **Animations** (#239): a video to `-Format gif` or `webp` is an animated GIF (one palette made from the clip,
    dithered) or animated WebP (libwebp at `-Quality`, default 75): 12 fps and at most 480 on the longest side
    unless `-Fps` or a size says otherwise, `-Start`/`-End` to cut, no sound, no metadata; a clip over 30 s gets a
    warning. Images in the same command become images. Not with `-ReplaceOriginal`, nor with the codec, bitrate and
    audio options.
- **Presets** (#239): `-Preset 'Web image'` on `Convert-MediaItem`, `Resize-MediaItem` and `Compress-MediaItem`
  starts from a named preset's values; parameters given win. Shipped: **Web image** (WebP q80, at most 1920, no
  metadata), **Messenger < 25 MB** (H.264/AAC MP4, at most 1280, 24 MB target in two passes), **Archive (HEVC CRF 22)**
  (MKV, slow), **Plays everywhere (H.264/AAC MP4)**, **GIF from clip** (12 fps, 480) and **WebP from clip** (15 fps, 640,
  q75). Your own are in `media-presets.psd1` next to your keys.ps1 (`%APPDATA%\pwshCommander`), data read with
  `Import-PowerShellDataFile`: `@{ 'Thumbnail' = @{ For = 'image'; Format = 'jpg'; MaxSide = 320 } }`; one with a shipped
  name replaces it. `For` (image, video, audio; none: all) refuses other files; a preset cannot set the files, the
  destination, `-ReplaceOriginal`, `-Force`, `-Recurse`, `-PassThru` or `-AsJob`; a parameter the command does not take
  is an error that names the command that does; a value is checked as if typed. `Get-MediaPreset [[-Name] <wildcard>]`
  lists them (Name, Source shipped|user, For, Commands, Settings as typed, Description, Parameters); `-Preset` completes
  with Tab. `Save-MediaPreset <name> @{ … } [-For image,video] [-Description]` and `Remove-MediaPreset <name>`
  write the file (as data: its comments are not kept). The dialogs start with **Preset** (those that fit the command
  and the selection; the format list's first entry then means the preset's) and end with **Save as preset (name)**,
  which puts `Save-MediaPreset … ;` before the line OK types.

- **`Get-MediaInfo [-LiteralPath] <paths> [-Recurse] [-Force]`** returns one object per media file: Kind (`image`, `video`,
  `audio`), Format, Width, Height, Duration, FrameRate, VideoCodec, AudioCodec, Bitrate (bits/s), Length (bytes),
  Rotation (clockwise degrees to show it upright), Hdr, HasAlpha, PixelFormat, BitsPerPixel, Frames, AudioChannels,
  SampleRate, AudioStreams, SubtitleStreams, HasExif, HasGps, Orientation (EXIF), ColorTransfer, Container, Engine
  and Path. It takes files from the pipeline (`Get-ChildItem *.jpg | Get-MediaInfo`), a folder gives its media
  files (`-Recurse`: also below it), and without paths it uses the selection. A file it cannot read is an error,
  and the others go on. Online-only files of a cloud folder (OneDrive…) are skipped with a warning that counts them;
  `-Force` reads them too, which downloads them.
- **Images are read by Windows** (WIC: PNG, JPEG, GIF, TIFF, BMP, ICO, and HEIC, WebP, AVIF or JPEG XL with their
  Windows extensions), so they need nothing installed. **Video, audio**, and images Windows cannot read are read by
  **ffprobe**.
- **ffmpeg is not shipped with the app.** **Install ffmpeg (winget)** in the palette types
  `winget install --id Gyan.FFmpeg --exact --source winget`; the plugin finds it on PATH or where winget put it, so
  the running session needs no restart. `Get-MediaTool [-Refresh]` shows whether it is there, its version, paths
  and encoders.
- **Media info** (palette, file-system panels) types `Get-MediaInfo $selPaths | Format-List`.
- **Columns** (#240): in file-system folders that hold media, the panels get **Resolution** (as shown, upright;
  images and video), **Duration** and **Codec** (`h264/aac`; video and audio) and **FPS** (video), each only where
  the folder has files it applies to (the folder tests `media-visual`, `media-av` and `media-video` look at its
  first 2000 files). They are `-Folder` columns, so the listing never waits: images are read by Windows, the rest
  by ffprobe, 6 at a time, for at most 6 seconds per folder; files not read by then fill in on a later listing. The
  facts are kept for the session by path, size and time, so a reload costs nothing and a changed file is read again.
  An online-only file of a cloud folder has no values, so showing a folder never downloads its files; they appear
  once the file is on the device. `.ts` and `.mts` files count as video only when their content is an MPEG transport
  stream, so a folder of TypeScript sources gets no media columns.
- **Explain** (#240): Ctrl+Shift+F3 on a video or audio file uses the plugin's describer `media-ffprobe`: ffprobe's
  facts (container, duration, bit rate, each stream, bits per pixel, HDR, rotation, subtitles, encoder; a location
  in the metadata only as "in the metadata") and ffprobe's JSON without location tags as the model's material,
  with instructions (`explain-media.md`) that ask where it plays, why it is the size it is, and which
  `Convert-MediaItem`, `Resize-MediaItem` or `Compress-MediaItem` line would help. Without ffmpeg the facts say so.
- **Agent** (#241): its `agent.md` gives the agent the four commands with their parameters, the shipped presets and
  how to choose (`Get-MediaInfo` first; smaller for chat or email → `Compress-MediaItem -TargetSize` or the Messenger
  preset; "1080p" → `Resize-MediaItem`; another format or "plays on my TV" → `Convert-MediaItem`; `-WhatIf` first
  for more than 10 files; `-ReplaceOriginal` only when asked). It knows the extras below too ("remove the location",
  "it's sideways", "just the sound"). The item menu's **Ask the agent…** sends the selection; the plugin adds no
  entry of its own.
- **Extras** (#242): same paths, selection, destination (next to each file), `-NamePattern`, `-Recurse`, `-Force`,
  `-WhatIf`, `-PassThru`, `-AsJob` and summary as the others.
  - **`Remove-MediaMetadata [-LiteralPath] <paths>`** writes copies without location, camera, dates, titles and
    comments (`name_clean.jpg`), for sharing: JPEG, PNG and WebP through `Edit-PcImageMetadata -Strip` (the picture's
    bytes untouched; colour profile and orientation kept), TIFF written again by Windows without metadata, HEIC and
    AVIF encoded again (quality 90; said so). Video and audio are copied stream by stream (`-map_metadata -1`,
    bit-exact) without data tracks (GPS, telemetry); each track's language and the chapters stay; the note lists the
    tags removed (`removed location, title; streams copied`). Other images (GIF, BMP…) are errors that name
    `Convert-MediaItem -StripMetadata`. `-ReplaceOriginal` cleans in place (originals to the Recycle Bin, whatever the
    size); a file with nothing to remove is left alone (`Left alone: 1 (nothing to change): …`).
  - **`Set-MediaOrientation [-LiteralPath] <paths> -Rotate 90|180|270 | -Flip Horizontal|Vertical`** turns
    (clockwise) and mirrors the picture as shown (`name_r90.jpg`, `name_flipH.mp4`, `name_flipH_r90.png`): JPEG by
    its EXIF orientation flag (`Edit-PcImageMetadata`, lossless); PNG, TIFF, BMP and GIF written again turned
    (`Convert-PcImage -Rotate -Flip`, nothing lost), WebP, AVIF and HEIC encoded again at quality 92 (said so).
    Videos (mp4, m4v, mov, mkv, webm) get their rotation flag set, the turn added to the one they have, streams
    copied (`-display_rotation`, ffmpeg 7 and later); a mirror, an older ffmpeg or an already mirrored video is
    encoded again with its own codec at the light CRF, audio copied. Audio is an error. `-ReplaceOriginal` turns in
    place, whatever the size.
  - **`Export-MediaAudio [-LiteralPath] <paths> [-Format auto|m4a|mp3|opus|flac|wav]`** writes the first audio track
    of each video (`name.m4a`): `auto` (the default) picks the format that takes the track as it is (AAC, ALAC → m4a,
    MP3 → mp3, Opus → opus, FLAC → flac, PCM → wav; others encoded as AAC into m4a); `-AudioCodec`, `-AudioBitrate`,
    `-Start`/`-End` and `-StripMetadata` as for Convert. The video stays; audio files and videos without sound are
    errors.
  - **`New-MediaContactSheet [-LiteralPath] <paths> [-Count 16] [-Columns 4] [-TileWidth 320] [-Format jpg|png]
    [-NoCaption]`** draws contact sheets. Each video gets `name_sheet.jpg`: `-Count` frames (2–100), each in the
    middle of its equal part of the video (ffmpeg, upright), `-Columns` across, `-TileWidth` pixels wide, its time
    under it and a line above with the name, duration, size and length. Images (in the order given) make one sheet
    together, `<folder>_sheet.jpg`, each fitted in a 4:3 cell with its name under it (read by Windows as for
    Convert-PcImage; no ffmpeg needed). JPEG at quality 90 or PNG, drawn by System.Drawing; a sheet over 120
    megapixels is an error. Written next to the video or the first image (`-Destination`, `-NamePattern` with [N]
    the video's or folder's name) with the overwrite questions (`-Force`); `-WhatIf`, `-PassThru` (Width, Height),
    `-AsJob`. Audio is an error.
  - **Item menu and palette**: **Rotate ▸** 90° right · 90° left · 180° · Flip horizontal · Flip vertical (images and
    videos in a container they keep, after Reduce size; palette `media-rotate-right`, `media-rotate-left`,
    `media-rotate-180`, `media-flip-horizontal`, `media-flip-vertical`) turns **in place** (`-ReplaceOriginal`: the
    original to the Recycle Bin; lossless for JPEG and video). **Remove metadata** (`media-strip`; JPEG, PNG, WebP,
    TIFF, HEIC, AVIF, video and audio) writes clean copies next to the originals. **Extract audio**
    (`media-extract-audio`; videos) writes the sound next to each video. **Contact sheet** (`media-contact-sheet`;
    images and videos) makes one sheet per video and one for the selected images.

#### Shipped: OhMyPosh

`resources/plugins/OhMyPosh` is a script-only plugin (ApiVersion 1.15) that sets the terminal's prompt with
[Oh My Posh](https://ohmyposh.dev). It does nothing until you turn it on. Its commands are in the palette:

- **Oh My Posh prompt…** asks for the theme (pwshCommander's, or a theme file) and types `Enable-OhMyPosh [-Theme …]`.
  When Oh My Posh is not installed, the dialog asks to install it, and OK types
  `winget install JanDeDobbeleer.OhMyPosh --source winget; Enable-OhMyPosh`; winget's own questions show in the
  terminal. Without a Nerd Font it also offers `oh-my-posh font install CascadiaCode`, for the icons.
- **Turn off the Oh My Posh prompt** types `Disable-OhMyPosh`, which brings the prompt before it back.
- **Edit the Oh My Posh theme** types `Edit-OhMyPoshTheme`: it copies the pwshCommander theme to
  `%APPDATA%\pwshCommander\pwshCommander.omp.json`, uses that copy and opens it. **Reload plugins** shows your changes.

The setting is `%APPDATA%\pwshCommander\ohmyposh.psd1`; other open tabs follow it at **Reload plugins**. Your `$PROFILE`
is not changed. If it starts Oh My Posh itself, this plugin's prompt replaces that one, and you can remove the line from
the profile: every new tab starts Oh My Posh twice otherwise. Turning the plugin off in Settings applies to new tabs.

The pwshCommander theme shows the folder, Git, the .NET version, a mark as administrator, the duration of commands of 2
seconds and more, and the exit code after a failure; outside the file system also the drive (`HKCU: Software`). It uses
Oh My Posh's streaming mode (a beta feature; older versions ignore it), which keeps one `oh-my-posh` process per tab.

Your own theme can show these values:

| In a theme | Value |
| --- | --- |
| `{{ .Env.PWSHCMD_DRIVE }}` | The drive's name (`C`, `HKCU`, `S3`); empty for a location without a drive. |
| `{{ .Env.PWSHCMD_SEL_COUNT }}` | The number of selected items, from 2 up; empty otherwise. |
| `{{ .Env.PWSHCMD_TARGET }}` | The other panel's folder. |

They are as of the last prompt: selecting files or moving in the other panel does not draw a new one.

### Checking a plugin: `Test-PcPlugin`

```powershell
Test-PcPlugin [-Path] <folder>
```

```text
PS> Test-PcPlugin ~\src\Hashes
Name         : Hashes
Version      : 1.0.0
Path         : C:\Users\me\src\Hashes
Status       : ok
Problems     : {}
Keys         : {Ctrl+Shift+H}
Commands     : {hashes-show, hashes-copy, hashes-verify}
MenuItems    : {Hash (SHA256), Verify hashes}
ToolbarItems : {Hashes}
Drives       : {}
Columns      : {}
HotlistItems : {}
Providers    : {}
Describers   : {}
Decorations  : {}
Colors       : {}
```

- It checks the folder as the app would load it, from anywhere: in the app's terminal or in a pwsh outside it that
  imported the bridge (`Import-Module <app>\bridge\PwshCommander.Bridge.dll`). Install nothing first.
- First the manifest checks of loading (see [Problems and troubleshooting](#problems-and-troubleshooting)): a plugin
  the app would skip gets `Status` `skipped` and the reason as its one problem. Disabled plugins are not checked
  for, since the folder is not in a plugins folder.
- Then its assemblies and entry script load, statement by statement, in a runspace of its own: a clean one, like a
  listing runspace (the bridge's cmdlets, no profile, none of your session's functions, no other plugin), after the
  app's default key mappings, so `-Before`/`-After` can name a default entry (your own keys.ps1 is not loaded).
  Every problem the app would report is in `Problems`, with its file and line, and each is also written as a
  warning.
- `Keys`, `Commands`, `MenuItems`, `ToolbarItems`, `Drives`, `Columns`, `HotlistItems`, `Providers` (the providers its `Modules` bring, API 1.2), `Describers` (registered and `describers\*.md`, API 1.4), `Decorations` (API 1.7) and `Colors` (its `Set-PcColor` rules, by what they match, API 1.7) list what it adds or replaces (removals are
  not listed). Its drives exist only in that runspace, its columns and describers are only listed, and an event its top level sends
  to the app (a `New-PcSession`, `Show-PcList` or `Show-PcDialog`; an overwrite question, which is then answered
  Skip) is a problem instead. Anything else the top level does happens for real: files it writes, an
  `Invoke-PcAdmin`, threads or timers it starts. Keep the top level to definitions and registrations.
- **Assemblies stay loaded** in the pwsh that ran it until that pwsh exits (.NET cannot unload them): a copy of the
  plugin in another folder then cannot load them in that session (Reload plugins skips it), and a rebuilt assembly
  is not loaded again. Test-PcPlugin warns about it; check such plugins in a new terminal tab or a pwsh outside
  the app.
- Ctrl+C stops it, also while the plugin's top level runs.
- A folder without `plugin.psd1` is an error.

### What is private

Every name starting with `__pc` (variables and functions: the DSL's and the loader's helpers) is private and may
change without notice. Do not call them. Everything else named in this reference is ApiVersion 1 (see below).

## Sample: the Hashes plugin

[`docs/plugin-sample/Hashes`](plugin-sample/Hashes) is a complete plugin. An integration test loads it and
runs its functions, so it stays in step with the app. To try it, copy the folder into
`%APPDATA%\pwshCommander\plugins\` and run **Reload plugins**. (The shipped [Checksums](#shipped-checksums) plugin
is the full tool: it writes and verifies checksum files.)

What it adds:

| Where | What |
| --- | --- |
| Command palette | **Hashes: show for the selection**, **Hashes: copy to the clipboard**, **Hashes: verify the checksum file under the cursor** |
| Ctrl+Shift+H | Shows the checksums of the selected files in the terminal. |
| Context menu of files | **Hash (SHA256)**, after Pack…; **Verify hashes** on `.sha256`, `.sha256sums` and `.md5` files. |
| Toolbar | A `hash` button. |
| Functions | `Get-PcChecksum`, `Copy-PcChecksum`, `Test-PcChecksumFile`, usable in the terminal too: `Get-PcChecksum $selPaths`. |

How it is built:

- **Settings.** `settings.psd1` next to the script can set another algorithm (`@{ Algorithm = 'MD5' }`). The script
  finds it through `$PcPlugin.Dir`, reads it into a plain variable (`$settings`, private), and keeps the result in
  `$script:HashesAlgorithm`, named after the plugin, for its functions.
- **Functions** do the work and have comment-based help, so `Get-Help Get-PcChecksum` works. They take paths as
  parameters instead of reading `$selPaths` themselves, so they work from the terminal and in pipelines too.
- **Commands** are thin scriptblocks that pass the selection variables to the functions. `hashes-show` is typed
  into the terminal (its output is the point). `hashes-copy` is `-Silent`: it only reports a line.
- **Keys, menu and toolbar** name the commands, so each command is written once.
- **Nothing runs at load** except reading the settings file: no output, no files written.

## Sample: the Bookmarks drive

[`docs/plugin-sample/Bookmarks`](plugin-sample/Bookmarks) adds `Bookmarks:\`, web bookmarks in folders, with all
five drive scriptblocks. It is tested like Hashes. After copying it into your plugins folder, open it from the
drive menu.

- **F4** opens the selected bookmarks in the browser, in this drive only (a scoped key, `-Path 'Bookmarks:\'`,
  with its own title in the F-key bar); the item menu has **Open in browser** there.
- **F7** makes a folder; a bookmark is made in the terminal: `New-Item -Path Bookmarks:\Docs -Value https://…`.
- **Shift+F6** renames, **F8** deletes (a folder with what is in it), **F5** to a folder on disk writes an
  Internet shortcut (`.url`) per bookmark, **F3** shows a bookmark's properties, its URL among them.

How it is built:

- **The data is a file**, `bookmarks.json` in the plugin's folder, read on every call. The listing pool and the
  terminal each run the scriptblocks in their own runspace, so in-memory state would differ between them; the
  file is the one copy. Until it exists, two starter bookmarks show.
- **Small functions** do the work (`Get-PcBookmarkData`, `Save-PcBookmarkData`…); the scriptblocks only call them.
- **The items** carry a type name, `Name`, `IsContainer` and their own `Url`.
- **Errors are thrown** (a bookmark without a URL, a name that exists, a destination that is not a folder on disk),
  so the panel and the terminal show the message.

## Sample: the Renamer dialog

[`docs/plugin-sample/Renamer`](plugin-sample/Renamer) adds **Rename with pattern…** to the command palette and to
the item menu of file-system panels (`Add-PcMenuItem … -Provider FileSystem`). It renames the selection with
find and replace, optionally a regular expression, and a case, and shows the old and new names as you type.

- **One function, `Get-PcRenamerPlan`, does the work**: it gives each item's old name, new name and path. The
  preview shows two of those columns; the command turns the changed ones into `Rename-Item` calls joined with
  `;`, so the rename is one line in history.
- **Every name is quoted** with `[PwshCommander.Bridge.Engine]::Quote()`, so file names with quotes rename safely.
- **Errors are thrown**: an invalid regular expression shows in the preview; OK with nothing to rename shows a
  message instead of typing an empty command.
- `Show-PcRenamer -Items (Get-ChildItem *.log)` opens it for other items than the selection.

## Sample: the Duplicates list

[`docs/plugin-sample/Duplicates`](plugin-sample/Duplicates) adds the command **Find duplicates…** (FileSystem
folders only). It lists every file under the active panel's folder whose content another file there has, grouped,
with two list actions: **Del** recycles the selected copies and takes them out of the list, **Ctrl+H** prints
their SHA-256 hashes in the terminal. Only files of the same size are hashed.

## Sample: the LogTail tab

[`docs/plugin-sample/LogTail`](plugin-sample/LogTail) adds **Follow in a new tab** to the item menu of `.log` and
`.txt` files: a tab of its own runs `Get-Content -LiteralPath '…' -Wait -Tail 40`, titled `tail <file>`. Ctrl+C
there stops following. It is one function, `Start-PcLogTail`, which quotes the path and calls `New-PcSession`.

## Sample: the GitStatus column

[`docs/plugin-sample/GitStatus`](plugin-sample/GitStatus) adds a **Git** column to file-system folders: `M`
modified, `A` added, `D` deleted, `R` renamed, `U` conflict, `?` untracked, empty when unchanged or outside a
repository; a folder shows `M` when something under it changed. Each folder costs one `git status`, cached for 2
seconds in the plugin's `$script:` state, so a listing never runs git per item. Without git on PATH the cells
stay empty. It is a simple per-item column (`-Value`, the listing waits for it): the shipped Git plugin does this
properly, without holding up the listing.

## Writing plugins with an AI agent

pwshCommander brings an [Agent Skill](https://agentskills.io): instructions, this reference and the samples, for the
coding agent you already use. Install it with **Install plugin skill for AI agents…** in the command palette or in
Settings → Plugins, or in the terminal:

```powershell
Install-PcSkill                                    # for the agents found on this computer
Install-PcSkill -Agent Claude, Codex               # for these
Install-PcSkill -Path C:\work\repo\.agents\skills   # in the skills folder of a project or of another agent
```

Then ask your agent, for example: "Write me a pwshCommander plugin that copies the selected files' MD5 hashes as a
Markdown table." It should check the plugin and ask you before it installs it. Read what it wrote: a plugin runs with your
rights (see [Security](#security)).

- **Folders:** `~\.claude\skills` for Claude Code, `~\.agents\skills` for Codex, GitHub Copilot and Gemini CLI, which share
  it. The skill is the folder `pwshcommander-plugins` in there.
- **After an app update** the app refreshes unedited copies in these two folders at its next start. For a copy you edited it
  only says that it is outdated. Copies installed with `-Path` are yours to update: run the command again.
- **States** (`Get-PcSkill`): `NotInstalled`; `Current`, the same as the app's; `Outdated`, from another app version, which
  installing replaces; `Edited`, changed by you, which only `-Force` replaces, with your copy going to the Recycle Bin (refused on drives without one: network, removable);
  `Foreign`, a link or a folder pwshCommander did not install, which it never touches.
- **Removing:** `Uninstall-PcSkill`. Uninstalling pwshCommander leaves the skill where it is, so remove it first.

## Problems and troubleshooting

**Settings → Plugins** shows every plugin found, with its status:

| Status | Meaning |
| --- | --- |
| loaded | Found and loaded. |
| disabled | Turned off in Settings (`disabledPlugins` in config.json). |
| replaced | A plugin of yours with the same Name replaces this shipped one. |
| not loaded | Skipped; the message says why. |

A plugin is skipped when:

- its manifest has a syntax error, or misses `Name`, `ApiVersion` or `EntryScript`;
- its `Name` has other characters than letters, digits, `.`, `_` and `-`;
- a file in its folder came from the internet (Mark of the Web). Check the files, then unblock them:
  `Get-ChildItem -LiteralPath <folder> -Recurse | Unblock-File`;
- its `ApiVersion` major is not 1, or its `MinAppVersion` is newer than the app;
- its entry script or an assembly is missing.

Errors while loading (a typo, a failing statement, a bad chord) appear in the terminal as a warning listing every
problem, and the first one flashes in the status bar. They name the plugin, its file and the line, for example
`plugin Hashes (Hashes.ps1): Set-PcKey: … (line 78)`.

After you edit a plugin's files, run **Reload plugins**. The listing pool and the administrator helper pick up the
change too.

To see every problem at once, without reloading the app, run
[`Test-PcPlugin <folder>`](#checking-a-plugin-test-pcplugin) in its terminal.

## Security

A plugin is PowerShell code that runs with your rights, and elevated in the administrator helper when you use
`Invoke-PcAdmin`. Install plugins only from people you trust, and read them first. pwshCommander does not ask before
loading a plugin. It does refuse plugins with downloaded files until you unblock them, so a plugin cannot start
working just by being unpacked from a download. PowerShell's execution policy does not apply to plugins (or to
keys.ps1).

## Sharing a plugin

1. Check it: `Test-PcPlugin <folder>` reports no problems.
2. Raise `Version` in `plugin.psd1` for every release, and set `MinAppVersion` to the oldest pwshCommander you tested
   it with: an older app skips it with a message instead of failing halfway.
3. Zip the folder itself (`Compress-PcArchive -LiteralPath .\MyPlugin -DestinationPath MyPlugin.zip`), so the zip
   holds `MyPlugin\plugin.psd1`.
4. Whoever installs it extracts the zip into `%APPDATA%\pwshCommander\plugins\` (command palette → "Open plugins
   folder"), reads it, and unblocks it: a downloaded zip passes its Mark of the Web to the files in it, and the app
   skips a plugin with such files (see [Security](#security)):
   `Get-ChildItem -LiteralPath "$env:APPDATA\pwshCommander\plugins\MyPlugin" -Recurse | Unblock-File`.
   Then **Reload plugins**.
5. To replace a shipped plugin, give yours the same `Name`: it loads instead, and Settings → Plugins shows the
   shipped one as replaced.

Your plugin is yours, also when it starts from one of the samples: they are under the MIT-0 licence, so you may use, share
and sell what you make from them, without a notice.

## ApiVersion 1

Everything in the [API reference](#api-reference-apiversion-1) is ApiVersion 1 and frozen: the functions and cmdlets
with their parameters, the selection variables, the UI action ids, `$PcPlugin`, the manifest's fields and the loading
rules. Names starting with `__pc` are not part of it.

- Versions 1.x of the API only add: new cmdlets, new parameters, new action ids. A plugin written for 1.0 keeps
  working; one that uses something added later sets `ApiVersion` to that 1.x (for example `'1.1'`) and
  `MinAppVersion` to the app that brought it.
- Added so far: 1.1 `Add-PcHotlistItem`; 1.2 `Modules` and content stores; 1.3 `Register-PcDrive -Read`, `Get-PcProcess`, `Show-PcProperties`; 1.4 describers; 1.5 `Rename-PcItems`, `Get-PcRenamePlan`, `Undo-PcRename`, `Show-PcDialog` fields' `Inline` and `Insert` and preview rows' `PcState`, `Get-PcFileHash`, `Compare-PcFolder`, `Sync-PcFolder`, `Start-PcJob Sync`, `Show-PcList -Id`; 1.6 `Get-PcCloudRoot`, `Get-PcCloudState`, `Set-PcCloudState`, `Get-PcFolderUsage` and the action id `usageView`; 1.7 `Register-PcFolderInfo`, `Register-PcColor`, `Set-PcColor`, `Remove-PcColor`, `Clear-PcKeys -Colors`, `Add-PcColorRule`, `Show-PcColorDialog`, `Register-PcColumn -Folder`, `-Tag` scopes, `Get-PcGitRoot`, `Get-PcGitStatus` and `Show-PcViewer`; 1.8 `Get-PcService`; 1.9 `Convert-PcImage`; 1.10 `Invoke-PcFfmpeg`; 1.11 `Add-PcMenuItem -Menu` (submenus), `Convert-PcImage -TargetSize -SkipLarger -Optimize -Palette`; 1.12 `Convert-PcImage -ReplaceOriginal`, `Invoke-PcFfmpeg -ReplaceOriginal`, `MediaReplace`; 1.13 `Invoke-PcFfmpeg -SkipLarger -FirstPass`; 1.14 up to 6 `Register-PcColumn -Folder` columns per folder; 1.15 `agent.md`, the agent's instructions; 1.16 `Edit-PcImageMetadata`, `Convert-PcImage -Rotate -Flip -AllowLarger`, `Invoke-PcFfmpeg -AllowLarger`, `ImageOrientation`; 1.17 `Select-PcItem -Cursor`; 1.18 `Show-PcIntro` and the action id `intro`; 1.19 `Get-PcFileIndex`, `Start-PcFileIndex`, `Update-PcFileIndex`, `Stop-PcFileIndex`, `Clear-PcFileHistory`; 1.20 `Register-PcDescriber -Contains`, `run` fences in a describer's `Markdown`, `Get-PcRepositoryCommand`; 1.21 `Get-PcPort`; 1.22 `IPcContentStore.TryMoveWithin`; 1.23 `Edit-PcItem`; 1.24 `Install-PcSkill`, `Uninstall-PcSkill`, `Get-PcSkill`, `Show-PcSkillDialog`.
- A change that would break plugins makes the API 2. An app with API 2 skips a plugin whose `ApiVersion` is 1.x
  with the message `needs plugin API 1; this app has 2.`, and the other way round, so an old plugin never loads
  half-working.
- Tests in the app's repository keep this reference equal to what a session has: every public command and every
  UI action id is documented here, and no undocumented one exists.
