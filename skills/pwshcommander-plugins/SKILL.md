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

## Workflow

1. **Clarify** what the plugin should do and where: which items, which key or menu. Ask only what changes the plugin.
2. **Choose** the extension point in the table below.
3. **Read** its reference and the closest sample before writing. For a first plugin, also read
   [getting-started](references/getting-started.md).
4. **Write** the plugin in a work folder, for example `.\MyPlugin`, never directly in the plugins folder.
5. **Check** it. Read the code first, because its top level really runs:

   ```
   pwsh -NoProfile -File <this skill's folder>/scripts/Test-Plugin.ps1 <plugin folder>
   ```

   It prints JSON. Exit code 0: no problems. 1: fix what `Problems` lists and check again. 2: it could not check; stderr
   says why. Also compare `Keys`, `Commands`, `Drives`, `Columns`… with what the plugin should add. In the app's own
   terminal, `Test-PcPlugin <folder>` does the same.
6. **Test the functions** where that is safe: the check only loads the plugin, it does not press its keys. In a fresh
   pwsh, dot-source a script that holds only functions, or copy a function out, and call it with real files. `$sel`,
   `$selPaths` and the dialogs exist only in the app.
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

Before writing your own code for hashes, renaming, comparing folders, processes, services, Git or cloud files, look in
[files-and-system](references/files-and-system.md); for images, video and audio in [media](references/media.md). Every
command with its parameters is in [cmdlets](references/cmdlets.md).

## Smallest plugin

`MyPlugin\plugin.psd1`:

```powershell
@{
    Name        = 'MyPlugin'
    Version     = '1.0.0'
    Description = 'Copies the names of the selected files.'
    Author      = 'the user'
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
  `$selPaths`, `$target` and `$source`. The scriptblocks of drives, columns, describers and of a dialog's `-Preview` and
  `-Command` run in the background: they see the plugin's functions, never the user's session or its variables.
- **Quote every value** put into the text of a command (a dialog's `-Command`, `New-PcSession`) with
  `[PwshCommander.Bridge.Engine]::Quote($value)`. Doubling apostrophes is not enough, since PowerShell also takes
  typographic quotes. Pass file names to `-LiteralPath`, never to `-Path`.
- **Keep listings fast.** A column's `-Value` has two seconds for a whole folder. Look slow things up once per folder,
  with `-Folder` or a cache.
- **Nothing named `__pc*`**: those names are private and change without notice.
- **`ApiVersion`** is that of the newest feature used; the references say "API 1.x" where something was added later. Set
  `MinAppVersion` only when you know the app version that brought it.
- **Free keys only.** The default keys and commands are taken; a plugin's binding would replace them. Prefer a menu entry
  or the command palette, and avoid `Ctrl+Alt+…` (AltGr).

## Safety

- A plugin runs with all the user's rights as soon as it is installed. Never install, replace or delete one without the
  user's agreement. When `%APPDATA%\pwshCommander\plugins\<Name>` exists already, say so and show what would change.
- Actions that delete or overwrite: use the Recycle Bin (`Remove-ItemToRecycleBin`) and the app's own `Copy-PcItem` and
  `Move-PcItem`, which ask about existing files.
- Use `Invoke-PcAdmin` only when the task really needs administrator rights, and tell the user.
- No passwords, tokens or keys in the plugin's files or in command text, which stays in the terminal's history.
