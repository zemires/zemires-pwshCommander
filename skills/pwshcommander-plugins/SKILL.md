---
name: pwshcommander-plugins
description: Write, change, fix or check plugins for pwshCommander, the two-panel file manager for Windows that runs on PowerShell 7. Use it when the user wants a pwshCommander plugin, or a new command, key, context menu entry, toolbar button, panel column, drive, dialog, list, describer or file colour in pwshCommander, and when a task involves plugin.psd1, keys.ps1, Register-PcDrive, Register-PcColumn, Show-PcDialog, Add-PcCommand or another *-Pc* command.
license: MIT-0
compatibility: Windows with PowerShell 7.4.6 or later (pwsh) and pwshCommander installed.
---

# Writing pwshCommander plugins

A plugin is a folder with a manifest (`plugin.psd1`) and a PowerShell script. The user's plugins are in
`%APPDATA%\pwshCommander\plugins\<Name>`. The references here describe the plugin API of the app version this skill came
with. Use only commands and parameters they document. Do not guess: there is no other public API.

`<app>` below is the app's folder, normally `%LOCALAPPDATA%\Programs\pwshCommander`.

## Workflow

1. **Clarify** what the plugin should do and where: which items, which key or menu. Ask only what changes the plugin. If the
   app already does it (see "Already in the app"), say so first.
2. **Choose** the extension point in the table below.
3. **Read** its reference and the closest sample before writing. For a first plugin, also read
   [getting-started](references/getting-started.md).
4. **Write** the plugin in a work folder, for example `.\MyPlugin`, never directly in the plugins folder.
5. **Check** it. Read the code first, because its top level really runs:

   ```
   pwsh -NoProfile -File "<this skill's folder>/scripts/Test-Plugin.ps1" "<plugin folder>"
   ```

   Keep the quotes, and write the paths with `/` in a Bash shell. It prints JSON. Exit code 0: no problems. 1 with JSON: fix
   what `Problems` lists and check again. 2, or 1 without JSON: the plugin was not checked; stderr says why (for example,
   PowerShell refused to run the script). Tell the user when you could not check it. Also compare `Keys`, `Commands`, `Drives`, `Columns`… with what the plugin should add. In the app's own
   terminal, `Test-PcPlugin <folder>` does the same.
6. **Test the functions** where that is safe: the check only loads the plugin, it does not press its keys. In a fresh
   pwsh, dot-source a script that holds only functions, or copy a function out, and call it with real files, also with names
   such as `it's [1].txt`. Functions that use the app's commands or `Quote` first need
   `Import-Module "<app>\bridge\PwshCommander.Bridge.dll"`. Compare the result with an independent source (the program's own list, a file you know), and
   measure how long a listing takes. `$sel`, `$selPaths` and the dialogs exist only in the app. Remove your test files.
7. **Show** the user what the plugin adds and what it does to their files. **Ask before installing.**
8. **Install** by copying the folder to `%APPDATA%\pwshCommander\plugins\<Name>`. Then tell the user to run **Reload
   plugins** from the command palette (Ctrl+Shift+P), and which key, menu entry or drive to try. Settings → Plugins shows
   the plugin's status and turns it off.

## Choosing the extension point

| The user wants | Use | Reference | Sample |
|---|---|---|---|
| An action on the selected files | `Add-PcCommand`, with `Set-PcKey` or `Add-PcMenuItem` | [keys-and-commands](references/keys-and-commands.md) | [Hashes](assets/samples/Hashes) |
| Options asked before an action, with a preview | `Show-PcDialog` | [dialogs-and-lists](references/dialogs-and-lists.md) | [Renamer](assets/samples/Renamer) |
| Results shown as a list to work with | `Show-PcList -Actions` | [dialogs-and-lists](references/dialogs-and-lists.md) | [Duplicates](assets/samples/Duplicates) |
| A long-running command in its own terminal tab | `New-PcSession` | [dialogs-and-lists](references/dialogs-and-lists.md) | [LogTail](assets/samples/LogTail) |
| Text or a report shown in the viewer | `Show-PcViewer` | [dialogs-and-lists](references/dialogs-and-lists.md) | |
| To browse something that is not files, as folders | `Register-PcDrive` | [drives](references/drives.md) | [Bookmarks](assets/samples/Bookmarks) |
| Extra information per file in the panels | `Register-PcColumn` | [columns-and-colours](references/columns-and-colours.md) | [GitStatus](assets/samples/GitStatus) |
| Files coloured by name, age, size or state | `Set-PcColor`, `Register-PcColor` | [columns-and-colours](references/columns-and-colours.md) | |
| Better explanations of a file type (Explain) | `Register-PcDescriber` or `describers\*.md` | [describers-and-agent](references/describers-and-agent.md) | [Describers](assets/samples/Describers) |
| The app's own agent to know the plugin | `agent.md` | [describers-and-agent](references/describers-and-agent.md) | [Hashes](assets/samples/Hashes) |
| A folder in the directory hotlist | `Add-PcHotlistItem` | [keys-and-commands](references/keys-and-commands.md) | |
| Copy jobs to and from a remote store (needs C#) | `IPcContentStore` | [content-stores](references/content-stores.md) | |

Before writing your own code for hashes, renaming, comparing folders, processes, services, network ports, Git or cloud files, look in
[files-and-system](references/files-and-system.md); for images, video and audio in [media](references/media.md). Every
command with its parameters is in [cmdlets](references/cmdlets.md).

## Already in the app

These plugins ship with the app: Azure, S3, SFTP (servers over SSH), Containers, Git, Processes, Services, Ports (which process
uses a network port), CloudDrives, MultiRename (rename many files by a pattern), DirSync (compare and synchronise folders), Checksums, DiskUsage, Repository, ShellExtensions, OhMyPosh and
Media (convert and resize; Resolution, Duration, Codec and FPS columns). When a wish overlaps with one of them, tell the user
and ask whether they still want their own. When you cannot ask, write it and mention the overlap in your answer. Give a new
plugin another `Name`: the same name replaces the shipped one.

## Smallest plugin

`MyPlugin\plugin.psd1`:

```powershell
@{
    Name        = 'MyPlugin'
    Version     = '1.0.0'
    Description = 'Copies the names of the selected files.'
    ApiVersion  = '1.0'
    EntryScript = 'MyPlugin.ps1'
}
```

`MyPlugin\MyPlugin.ps1`:

```powershell
function Copy-MyPluginName([string[]]$LiteralPath) {
    $LiteralPath | ForEach-Object { Split-Path -Leaf $_ } | Set-Clipboard
}

Add-PcCommand myplugin-copy-names -Title 'Copy names' { Copy-MyPluginName $selPaths }
Add-PcMenuItem 'Copy names' myplugin-copy-names
```

## Rules

- **Only definitions at the top level**: functions, settings, `Add-Pc…`, `Set-Pc…` and `Register-Pc…` calls. The entry
  script runs in the terminal session, again in every runspace that lists folders, and in the administrator helper. No
  output, no files written, no processes started, no questions.
- **`$PcPlugin.Dir`, not `$PSScriptRoot`**, which is empty in an entry script. `$PcPlugin` is gone after loading, so keep
  what functions need: `$script:MyPluginDir = $PcPlugin.Dir`.
- **Prefix** `$script:` variables with the plugin's name: all plugins share one global scope. Function names are global
  too, so make them distinctive. Plain variables are gone after loading.
- **Know where a scriptblock runs.** Commands, keys and menu entries run in the terminal session and see `$sel`,
  `$selPaths`, `$target` and `$source`. The scriptblocks of columns, describers and of a dialog's `-Preview` and `-Command`
  run in the background: they see the plugin's functions, never the user's session or its variables. A drive's scriptblocks
  run in both: in the background when a panel lists, in the terminal for typed commands, which F5, F7, F8 and renaming are.
- **`$script:` state is not shared** between those places: each has its own copy. Keep only what never changes there, such as a
  folder. A drive's items or anything a command changes belongs in a file or comes from the source each time, or a panel goes
  on showing what was deleted.
- **Quote every value** put into the text of a command (a dialog's `-Command`, `New-PcSession`) with
  `[PwshCommander.Bridge.Engine]::Quote($value)`. Doubling apostrophes is not enough, since PowerShell also takes
  typographic quotes. Pass file names to `-LiteralPath`, never to `-Path`.
- **Keep listings fast**: the panel waits for a drive's `-List`, and for a column's `-Value`, which is stopped after two seconds
  for the whole folder.
  - A column that opens files or starts a program uses `-Folder` (API 1.7), which runs after the listing.
  - Opening an online-only cloud file (OneDrive) downloads it. Skip files with the `Offline`
    attribute, `0x40000` or `0x400000`.
  - Starting a program takes from a tenth of a second to several. Never do it on every
    listing; keep the answer: `if (-not $script:MyPluginRoot) { $script:MyPluginRoot = npm root -g }`.
- **Ask the program, do not guess**: where a tool keeps its data comes from the tool (`npm root -g`, `git rev-parse`), not
  from its usual folder, which may exist and be out of date. When it cannot answer, `throw` a clear message.
- **Nothing named `__pc*`**: those names are private and change without notice.
- **`ApiVersion`** is that of the newest feature used; the references say "API 1.x" where something was added later. Set
  `MinAppVersion` only when you know the app version that brought it.
- **Free keys only.** A plugin's `Set-PcKey` silently replaces the binding of a key that is taken, and the check does not tell.
  Prefer a menu entry or the command palette. Before you bind a key, search for it in `<app>\keys.ps1`,
  `<app>\plugins\*\*.ps1`, `%APPDATA%\pwshCommander\keys.ps1` and `%APPDATA%\pwshCommander\plugins\*\*.ps1`. When you cannot
  read them, bind no key. Avoid `Ctrl+Alt+…` (AltGr).
- **`Author` is optional.** Set it only to what the user tells you, never to a name or address from their account.

## Safety

- A plugin runs with all the user's rights as soon as it is installed. Never install, replace or delete one without the
  user's agreement. When `%APPDATA%\pwshCommander\plugins\<Name>` exists already, say so and show what would change.
- Actions that delete or overwrite: use the Recycle Bin (`Remove-ItemToRecycleBin`) and the app's own `Copy-PcItem` and
  `Move-PcItem`, which ask about existing files.
- Use `Invoke-PcAdmin` only when the task really needs administrator rights, and tell the user.
- No passwords, tokens or keys in the plugin's files or in command text, which stays in the terminal's history.
