# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# pwshCommander default key mappings and item context menu.
#
# This is the app's default, replaced on every update: do not edit it. Your own changes go in
# %APPDATA%\pwshCommander\keys.ps1 ("Edit key mappings" in the command palette), which loads after this
# file and can add, replace or remove what it defines:
#   Set-PcKey on a chord bound here replaces it, Remove-PcKey <chord> unbinds it;
#   Add-PcCommand / Add-PcMenuItem / Add-PcToolbarItem with a name / title used here replace it,
#   Remove-PcCommand <name>, Remove-PcMenuItem <title> and Remove-PcToolbarItem <title> drop it;
#   Add-PcMenuItem / Add-PcToolbarItem -Before / -After 'Title' places an entry (or a separator) next to
#   one of these; Clear-PcKeys [-Keys] [-Commands] [-Menu] [-Toolbar] [-Hotlist] drops all of this.
# Both files are dot-sourced into the pwsh session; run "Reload key mappings" (Ctrl+Shift+P) after editing.
#
#   Set-PcKey <chord> <action>                 UI action (list below) or a command from Add-PcCommand
#   Set-PcKey <chord> { PowerShell }           runs in the session, typed in the terminal and kept in history
#        -Title 'Shown in the F-key bar'  -Silent (not typed)  -Terminal (focus the terminal while it runs)
#        -InTerminal  the key works while the terminal has focus too, on the active panel (PSReadLine
#                     never sees it; bind the chord again without it to give it back to PSReadLine)
#   Set-PcKey <chord> -Prompt 'text' [-Edit]   asks the agent (it sees the selection and panels);
#        -Edit puts the text in the agent's input to finish instead of sending it
#   Add-PcCommand <name> { PowerShell }        named command: command palette, keys and menu can use it
#   Add-PcPrompt <name> 'text' [-Edit]         named agent prompt: command palette, keys and menu can use it
#   Add-PcMenuItem 'Title' <action|{ PowerShell }|-Prompt 'text'> [-Extension zip,7z] [-File] [-Directory]
#   Add-PcMenuItem -Separator
#   -Provider Registry,PcScript / -Path 'C:\Users\me\OneDrive','Proc:\'  on Set-PcKey, Add-PcCommand,
#        Add-PcPrompt, Add-PcMenuItem and their Remove-: only in panels of that provider / in or below that
#        folder (wildcards * ?), where they win over the same key, command or menu title without them
#   Add-PcToolbarItem 'Title' <action|{ PowerShell }|-Prompt 'text'> [-Icon name] [-Tooltip 'text']
#   Add-PcToolbarItem -Separator               toolbar in the title bar; Remove-PcToolbarItem <title>
#   Add-PcHotlistItem 'Title' <path> [-Icon name]   an entry in the directory hotlist (Ctrl+D);
#   Add-PcHotlistItem 'Title' -Items { paths }      entries listed each time it opens; Remove-PcHotlistItem <title>
#
# Toolbar icons (-Icon; or a character / emoji; UI actions have a default icon):
#   app:     back forward up home history refresh find filter pack unpack swap star eye eyeOff table copy move
#            folderPlus trash file edit paste sort info windows check drive terminal agent explain rename usage plus code settings
#   files:   folder folderOpen filePlus fileText fileCode image music video archive save
#   actions: download upload sync cut link external share compare play stop pause close minus print
#   things:  terminalBox globe cloud git database server monitor process package lock unlock key shield user
#            mail calendar clock bookmark tag flag heart bell bolt bug wrench rocket layers columns list grid
#            hash help warning chat sun moon
#
# Chords: F1..F12, Shift+F12, Ctrl+Q, Alt+X, Ctrl+Alt+Shift+Del, Num+, Ctrl+\ ... Letters as upper case.
# An Alt+<character> left unbound starts a quick search with that character.
#
# PowerShell bindings see the selection variables: $sel (items), $selPaths, $cur (cursor item),
# $other / $otherPaths (other panel), $target (other panel's folder), $source (this panel's folder).
# Functions you define in this file can be called from them.
#
# UI actions: cursorUp cursorDown cursorLeft cursorRight pageUp pageDown home end open openWith openArchive parent root switchPanel
#   toggleSelect toggleSelectSize selectUp selectDown selectPageUp selectPageDown selectHome selectEnd selectMask deselectMask invertSelection selectAll
#   deselectAll reread view viewWindow explain edit copy copyHere move rename mkdir delete deletePermanent pack unpack drivesLeft drivesRight find goToFile
#   openInOther swapPanels equalPanels columnsDialog fitColumns resetColumns back forward folderHistory nameToCmd pathToCmd dirToCmd paste sortName sortExt sortTime sortSize hotlist hotlistAdd
#   toggleHidden toggleView normalView formatView galleryView usageView thumbBigger thumbSmaller toggleTerminal focusNext focusPrev commandPalette settings about intro jobs quickFilter quickSearch clearFilter
#   contextMenu shellMenu properties reloadKeys reloadPlugins openPlugins openLogs pluginSettings editKeys viewDefaultKeys
#   toggleAgent agentDockRight agentDockBottom agentNewChat agentExplainError agentSettings editAgentInstructions viewAgentInstructions

# ---------------------------------------------------------------- cursor and navigation
Set-PcKey Up cursorUp
Set-PcKey Down cursorDown
Set-PcKey PageUp pageUp
Set-PcKey PageDown pageDown
Set-PcKey Home home
Set-PcKey End end
Set-PcKey Left cursorLeft                    # gallery view: the previous / next tile
Set-PcKey Right cursorRight
Set-PcKey Enter open
Set-PcKey Shift+Enter openWith
Set-PcKey Backspace parent
Set-PcKey Ctrl+PageUp parent -InTerminal
Set-PcKey Ctrl+PageDown openArchive             # any file that is an archive inside: docx, jar, apk…
Set-PcKey 'Ctrl+\' root
Set-PcKey Tab switchPanel
Set-PcKey Shift+Tab switchPanel
Set-PcKey Ctrl+Tab focusNext -InTerminal       # focus: terminal → left → right panel (→ agent)
Set-PcKey Ctrl+Shift+Tab focusPrev -InTerminal
Set-PcKey Ctrl+Up cursorUp -InTerminal         # move the active panel's cursor from the terminal too
Set-PcKey Ctrl+Down cursorDown -InTerminal
Set-PcKey Ctrl+Shift+Up pageUp -InTerminal
Set-PcKey Ctrl+Shift+Down pageDown -InTerminal
Set-PcKey Ctrl+Left openInOther
Set-PcKey Ctrl+Right openInOther
Set-PcKey Ctrl+U swapPanels -InTerminal
Set-PcKey Alt+Left back -InTerminal         # folder history, per panel
Set-PcKey Alt+Right forward -InTerminal
Set-PcKey Alt+Down folderHistory -InTerminal
Set-PcKey Alt+F1 drivesLeft -InTerminal
Set-PcKey Alt+F2 drivesRight -InTerminal
Set-PcKey Ctrl+D hotlist -InTerminal
Set-PcKey Ctrl+Shift+D hotlistAdd -InTerminal # add the current folder to the hotlist, or remove it

# ---------------------------------------------------------------- selection
Set-PcKey Ins toggleSelect
Set-PcKey Space toggleSelectSize
Set-PcKey Shift+Up selectUp
Set-PcKey Shift+Down selectDown
Set-PcKey Shift+PageUp selectPageUp          # select from the cursor a page up
Set-PcKey Shift+PageDown selectPageDown      # ... a page down
Set-PcKey Shift+Home selectHome              # ... to the first item
Set-PcKey Shift+End selectEnd                # ... to the last item
Set-PcKey Num+ selectMask
Set-PcKey Num- deselectMask
Set-PcKey Num* invertSelection
Set-PcKey '+' selectMask                     # Expand Selection: + - * on the main keyboard too
Set-PcKey '-' deselectMask                   # Shrink Selection
Set-PcKey '*' invertSelection
Set-PcKey Ctrl+A selectAll
Set-PcKey Ctrl+Num+ selectAll
Set-PcKey Ctrl+Num- deselectAll

# ---------------------------------------------------------------- file operations (F-key bar)
Set-PcKey F2 reread
Set-PcKey Ctrl+R reread
Set-PcKey F3 view
Set-PcKey Alt+F3 viewWindow
Set-PcKey Ctrl+Shift+F3 explain             # what the selected files are: their facts (the agent explains them)
Set-PcKey F4 edit
Set-PcKey F5 copy
Set-PcKey Shift+F5 copyHere                 # copy within this folder, under a new name
Set-PcKey F6 move
Set-PcKey Shift+F6 rename
Set-PcKey F7 mkdir
Set-PcKey F8 delete                         # Recycle Bin, or permanently (Settings)
Set-PcKey Del delete
Set-PcKey Shift+F8 deletePermanent          # always the other way
Set-PcKey Shift+Del deletePermanent
Set-PcKey Alt+F7 find
Set-PcKey Ctrl+G goToFile -InTerminal        # a file of this repository by a few letters, with preview
Set-PcKey Alt+F5 pack                       # selection into an archive
Set-PcKey Alt+F6 unpack                     # selected archives (or entries inside one)
Set-PcKey Ctrl+C clipboardCopy              # selection onto the Windows clipboard
Set-PcKey Ctrl+X clipboardCut               # ... to be moved when pasted
Set-PcKey Ctrl+Shift+C copyPaths -InTerminal # full paths as text, one per line (terminal: its selection, if any)
Set-PcKey Ctrl+V paste                      # clipboard files into this folder (text: command line)

# ---------------------------------------------------------------- command line
Set-PcKey Ctrl+Enter nameToCmd
Set-PcKey Ctrl+Shift+Enter pathToCmd -InTerminal
Set-PcKey Ctrl+P dirToCmd -InTerminal

# ---------------------------------------------------------------- view
Set-PcKey Ctrl+F3 sortName -InTerminal
Set-PcKey Ctrl+F4 sortExt -InTerminal
Set-PcKey Ctrl+F5 sortTime -InTerminal
Set-PcKey Ctrl+F6 sortSize -InTerminal
Set-PcKey Ctrl+H toggleHidden
Set-PcKey Ctrl+Shift+F1 galleryView          # thumbnails (gallery) / back to the list
Set-PcKey Ctrl+Shift+Num+ thumbBigger        # gallery thumbnails larger / smaller (also Ctrl+mouse wheel)
Set-PcKey Ctrl+Shift+Num- thumbSmaller
Set-PcKey Ctrl+S quickFilter
Set-PcKey Esc clearFilter

# ---------------------------------------------------------------- app
Set-PcKey Ctrl+O toggleTerminal
Set-PcKey Ctrl+Shift+P commandPalette
Set-PcKey F1 commandPalette                  # shown first on the F-key bar
Set-PcKey 'Ctrl+,' settings
Set-PcKey Ctrl+J jobs -InTerminal
Set-PcKey Ctrl+N newSession                  # new PowerShell session (terminal tab); works in the terminal too
Set-PcKey Ctrl+Shift+A toggleAgent          # agent pane: open / focus / close; works in the terminal too
Set-PcKey Ctrl+Shift+E agentExplainError    # ask the agent about the last failed command; works in the terminal too
Set-PcKey Shift+F10 contextMenu
Set-PcKey ContextMenu contextMenu
Set-PcKey Ctrl+Shift+F10 shellMenu          # the Windows (Explorer) menu; also Shift+right click
Set-PcKey Alt+Enter properties              # Windows Properties of the item or selection

# ---------------------------------------------------------------- commands
Add-PcCommand zip -Title 'Compress selection to archive.zip' {
    # Added to archive.zip if it exists; entries of the same name are asked about (-Force replaces them).
    Compress-PcArchive -LiteralPath $selPaths -DestinationPath (Join-Path $target 'archive.zip')
}
# File colours: a dialog that adds a Set-PcColor rule to your keys.ps1 (the default file defines none).
Add-PcCommand color-items -Title 'Colour files and folders…' -Silent { Show-PcColorDialog $selPaths }
# The agent skill for writing plugins: Claude Code, Codex, Copilot and Gemini CLI learn pwshCommander's plugin API.
Add-PcCommand install-skill -Title 'Install plugin skill for AI agents…' -Silent { Show-PcSkillDialog }
# "Open in new terminal" (Ctrl+T), "Open in Windows Explorer" (Ctrl+E) and "Open in VS Code" come from the shipped
# ShellExtensions plugin (Settings → Plugins).

# ---------------------------------------------------------------- right-click menu of panel items
Add-PcMenuItem 'Open' open
Add-PcMenuItem 'View' -File view
Add-PcMenuItem 'Explain…' explain
Add-PcMenuItem 'Edit' -File edit
Add-PcMenuItem -Separator
Add-PcMenuItem 'Copy' copy
Add-PcMenuItem 'Move' move
Add-PcMenuItem 'Rename' rename
Add-PcMenuItem 'New folder…' mkdir
Add-PcMenuItem 'Delete' delete
Add-PcMenuItem -Separator
Add-PcMenuItem 'Calculate size' -Directory toggleSelectSize
Add-PcMenuItem 'Extract here' -Extension 7z,bz2,gz,rar,tar,tbz,tbz2,tgz,txz,tzst,xz,zip,zst {
    # Existing files are asked about (-Force overwrites them).
    Expand-PcArchive -LiteralPath $selPaths -DestinationPath $source
}
Add-PcMenuItem 'Unpack…' -Extension 7z,bz2,gz,rar,tar,tbz,tbz2,tgz,txz,tzst,xz,zip,zst unpack
Add-PcMenuItem 'Pack…' pack
Add-PcMenuItem 'Ask the agent…' -Prompt 'About the selected items: ' -Edit
Add-PcMenuItem -Separator
Add-PcMenuItem 'Path to command line' pathToCmd
Add-PcMenuItem 'Windows menu…' shellMenu
Add-PcMenuItem 'Properties' properties

# ---------------------------------------------------------------- toolbar (title bar)
# Settings → General → Toolbar shows it as icons, icons and text, or text (also: right click on it).
Add-PcToolbarItem 'Back' back
Add-PcToolbarItem 'Forward' forward
Add-PcToolbarItem 'Up' parent
Add-PcToolbarItem -Separator
Add-PcToolbarItem 'Find' find
Add-PcToolbarItem 'Filter' quickFilter
Add-PcToolbarItem -Separator
Add-PcToolbarItem 'Pack' pack
Add-PcToolbarItem 'Unpack' unpack
Add-PcToolbarItem -Separator
Add-PcToolbarItem 'Swap' swapPanels
Add-PcToolbarItem 'Hotlist' hotlist
Add-PcToolbarItem 'Hidden' toggleHidden
Add-PcToolbarItem -Separator
Add-PcToolbarItem 'Explain…' explain
Add-PcToolbarItem 'Agent' toggleAgent
