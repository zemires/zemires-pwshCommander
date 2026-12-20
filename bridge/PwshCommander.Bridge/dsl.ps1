# pwshCommander key-mapping DSL (keys.ps1 and plugins): Set-PcKey, Add-PcCommand, Add-PcMenuItem…
# Dot-sourced by init.ps1 (the main session), pool.ps1 (every listing runspace) and the administrator helper,
# so plugins can call these functions everywhere; only the main session publishes the result (__pcPublishKeys).

# ---------------------------------------------------------------- key mappings and context menu (keys.ps1)
# Two files are dot-sourced at global scope and call the functions below: the app's default keys.ps1
# (resources, replaced on update), then the user's keys.ps1 ($env:PWSHCMD_KEYS), which adds to it,
# overrides it (a later Set-PcKey / Add-PcCommand / Add-PcMenuItem / Add-PcToolbarItem of the same chord,
# name or title wins) or removes from it (Remove-PcKey / Remove-PcCommand / Remove-PcMenuItem /
# Remove-PcToolbarItem, Clear-PcKeys).
# __pcPublishKeys sends the result to the app. A binding is a UI action id / command name (string) or
# PowerShell (scriptblock, sent as text and run in this session, so functions defined in keys.ps1 are
# available to it).


function global:__pcResetKeys {
    $global:__pcKeys = @{
        keys     = [Collections.Generic.List[object]]::new()
        commands = [Collections.Generic.List[object]]::new()
        menu     = [Collections.Generic.List[object]]::new()
        toolbar  = [Collections.Generic.List[object]]::new()
        hotlist  = [Collections.Generic.List[object]]::new()
        errors   = [Collections.Generic.List[string]]::new()
    }
}

# What a key or menu entry does: an action or command name, a { scriptblock }, or an agent prompt
# (-Prompt; -Edit puts it in the agent's input instead of sending it). A mistake is added to the errors and
# gives $null: no throw, since the loader also reports every new $Error entry, caught or not.
function global:__pcBinding($Do, [string]$What, [string]$Prompt, [switch]$Edit, [switch]$HasPrompt) {
    $e = if ($HasPrompt) {
        if ($null -ne $Do) { 'give an action, a { scriptblock } or -Prompt, not both.' }
        elseif (-not $Prompt.Trim()) { 'the prompt is empty.' }
        else { return @{ prompt = $Prompt; edit = [bool]$Edit } }
    }
    elseif ($Do -is [scriptblock]) { return @{ script = $Do.ToString().Trim() } }
    elseif ($Do -is [string] -and $Do) { return @{ action = $Do } }
    elseif ($null -eq $Do) { 'expected an action name, a { scriptblock } or -Prompt.' }
    else { "expected an action name, a { scriptblock } or -Prompt, got '$Do'." }
    $__pcKeys.errors.Add("${What}: $e")
    $null
}

# -Provider / -Path / -Tag of a key, command or menu entry: @{ provider = @(…); path = @(…) [; tag = @(…)] }, or
# $null (everywhere). $Bound is the caller's $PSBoundParameters (its -Tag is read from there): a parameter given
# with nothing in it (-Path $env:Unset) is an error, so the entry is not added at all instead of applying everywhere.
function global:__pcScope([string[]]$Provider, [string[]]$Path, $Bound) {
    $p = @(foreach ($x in @($Provider)) { if ($x -and $x.Trim()) { $x.Trim() } })
    $q = @(foreach ($x in @($Path)) { if ($x -and $x.Trim()) { $x.Trim() } })
    $t = @(if ($Bound -and $Bound.ContainsKey('Tag')) { foreach ($x in @($Bound['Tag'])) { if ($x -and "$x".Trim()) { "$x".Trim().ToLowerInvariant() } } })
    if ($Bound -and $Bound.ContainsKey('Provider') -and $p.Count -eq 0) { throw '-Provider is empty: give a provider name, or leave -Provider out.' }
    if ($Bound -and $Bound.ContainsKey('Path') -and $q.Count -eq 0) { throw '-Path is empty: give a folder or wildcard, or leave -Path out.' }
    if ($Bound -and $Bound.ContainsKey('Tag') -and $t.Count -eq 0) { throw '-Tag is empty: give a folder tag (Register-PcFolderInfo), or leave -Tag out.' }
    if ($p.Count -eq 0 -and $q.Count -eq 0 -and $t.Count -eq 0) { return $null }
    $s = @{ provider = $p; path = $q }
    if ($t.Count) { $s.tag = @($t | Select-Object -Unique) }
    $s
}

# A scope as text for comparing two: case-insensitive, order-free, '' for none.
function global:__pcScopeKey($Scope) {
    if (-not $Scope) { return '' }
    $p = @($Scope.provider | ForEach-Object { "$_".ToLowerInvariant() } | Sort-Object)
    $q = @($Scope.path | ForEach-Object { "$_".ToLowerInvariant().Replace('/', '\').TrimEnd('\') } | Sort-Object)
    $t = @($Scope.tag | ForEach-Object { "$_".ToLowerInvariant() } | Sort-Object)
    $k = ($p -join '|') + '#' + ($q -join '|')
    if ($t.Count) { $k += '#' + ($t -join '|') }
    $k
}

<#
.SYNOPSIS
Binds a key chord (F5, Shift+F12, Ctrl+Q, Alt+X, Ctrl+Shift+Enter…) to a UI action, a command
defined with Add-PcCommand or Add-PcPrompt, or a PowerShell scriptblock. The selection variables ($sel,
$selPaths, $cur, $other, $otherPaths, $target, $source) are available to the scriptblock.
-Prompt 'text' sends the text to the agent instead (it sees the selection and the panels); with -Edit it
is put in the agent's input to finish first.
-InTerminal makes the key work while the terminal has focus too (it then never reaches PSReadLine); it acts
on the active panel.
#>
function global:Set-PcKey {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Chord,
        [Parameter(Position = 1)]$Do,
        [string]$Prompt,
        [switch]$Edit,
        [string]$Title,
        [switch]$Silent,
        [switch]$Terminal,
        [switch]$InTerminal,
        [string[]]$Provider,
        [string[]]$Path,
        [string[]]$Tag
    )
    if (-not (__pcTestChord $Chord 'Set-PcKey')) { return }
    $b = __pcBinding $Do "Set-PcKey $Chord" $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
    if (-not $b) { return }
    $b.chord = $Chord; $b.title = $Title; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
    if ($InTerminal) { $b.inTerminal = $true }
    $s = __pcScope $Provider $Path $PSBoundParameters
    if ($s) { $b.scope = $s }
    $__pcKeys.keys.Add($b)
}

function global:__pcTestChord([string]$Chord, [string]$What) {
    $mods = '(Ctrl\+)?(Alt\+)?(Shift\+)?'
    if ($Chord -match "^$mods(F([1-9]|1[0-9]|2[0-4])|[A-Z0-9]|Up|Down|Left|Right|PageUp|PageDown|Home|End|Enter|Esc|Tab|Space|Backspace|Ins|Del|ContextMenu|Num[-+*/]|[^\sA-Za-z0-9])$") { return $true }
    $__pcKeys.errors.Add("${What}: '$Chord' is not a key chord (examples: F5, Shift+F12, Ctrl+Q, Alt+Left).")
    $false
}

<#
.SYNOPSIS
Unbinds key chords, for example ones the default keys.ps1 binds: Remove-PcKey F7, Ctrl+U
#>
function global:Remove-PcKey {
    param([Parameter(Mandatory, Position = 0)][string[]]$Chord, [string[]]$Provider, [string[]]$Path, [string[]]$Tag)
    # Sent as an entry, so the app applies it in order and compares chords in its normalized form; with
    # -Provider / -Path it unbinds only the key of that scope.
    $s = __pcScope $Provider $Path $PSBoundParameters
    foreach ($c in $Chord) {
        if (-not (__pcTestChord $c 'Remove-PcKey')) { continue }
        $r = @{ chord = $c; remove = $true }
        if ($s) { $r.scope = $s }
        $__pcKeys.keys.Add($r)
    }
}

<#
.SYNOPSIS
Defines a named PowerShell command: listed in the command palette, usable as Set-PcKey / Add-PcMenuItem target.
A command of the same name (from the default keys.ps1) is replaced.
#>
function global:Add-PcCommand {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Name,
        [Parameter(Mandatory, Position = 1)][scriptblock]$Script,
        [string]$Title,
        [switch]$Silent,
        [switch]$Terminal,
        [string[]]$Provider,
        [string[]]$Path,
        [string[]]$Tag
    )
    $c = @{ name = $Name; title = $Title; script = $Script.ToString().Trim(); silent = [bool]$Silent; terminal = [bool]$Terminal }
    $s = __pcScope $Provider $Path $PSBoundParameters
    if ($s) { $c.scope = $s }
    $i = __pcFindIndex $__pcKeys.commands 'name' $Name (__pcScopeKey $s)
    if ($i -ge 0) { $__pcKeys.commands[$i] = $c } else { $__pcKeys.commands.Add($c) }
}

<#
.SYNOPSIS
Removes named commands, for example ones the default keys.ps1 defines.
#>
function global:Remove-PcCommand {
    param([Parameter(Mandatory, Position = 0)][string[]]$Name, [string[]]$Provider, [string[]]$Path, [string[]]$Tag)
    $k = __pcScopeKey (__pcScope $Provider $Path $PSBoundParameters)
    foreach ($n in $Name) {
        $i = __pcFindIndex $__pcKeys.commands 'name' $n $k
        if ($i -ge 0) { $__pcKeys.commands.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcCommand: no command '$n'.") }
    }
}

<#
.SYNOPSIS
Defines a named agent prompt: listed in the command palette, usable as Set-PcKey / Add-PcMenuItem target.
The agent gets the text with the selection and the panels; -Edit puts it in the agent's input to finish
first. It shares names with Add-PcCommand (one replaces the other; Remove-PcCommand removes it).
#>
function global:Add-PcPrompt {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Name,
        [Parameter(Mandatory, Position = 1)][AllowEmptyString()][string]$Prompt,
        [string]$Title,
        [switch]$Edit,
        [string[]]$Provider,
        [string[]]$Path,
        [string[]]$Tag
    )
    $c = __pcBinding $null "Add-PcPrompt $Name" $Prompt -Edit:$Edit -HasPrompt
    if (-not $c) { return }
    $c.name = $Name; $c.title = $Title
    $s = __pcScope $Provider $Path $PSBoundParameters
    if ($s) { $c.scope = $s }
    $i = __pcFindIndex $__pcKeys.commands 'name' $Name (__pcScopeKey $s)
    if ($i -ge 0) { $__pcKeys.commands[$i] = $c } else { $__pcKeys.commands.Add($c) }
}

# Index of the first entry whose $Field equals $Value (case-insensitive), else -1. With $ScopeKey (__pcScopeKey;
# '' = unscoped) only an entry of that scope counts; without it ($null) any scope does.
function global:__pcFindIndex($List, [string]$Field, [string]$Value, $ScopeKey = $null) {
    for ($i = 0; $i -lt $List.Count; $i++) {
        if ($null -ne $ScopeKey -and (__pcScopeKey $List[$i].scope) -ne $ScopeKey) { continue }
        if (-not $List[$i].separator -and [string]::Equals($List[$i][$Field], $Value, [StringComparison]::OrdinalIgnoreCase)) { return $i }
    }
    -1
}

<#
.SYNOPSIS
Adds an entry to the right-click menu of panel items. -Extension / -File / -Directory limit it to
matching items; with several selected items it shows only if every one matches.
An entry with the title of an existing one replaces it in place; -Before / -After 'Title' place the entry
(or a separator) next to an existing entry instead, moving it if it existed. Otherwise it goes at the end.
A -Before / -After entry that does not exist is reported, and the entry is added as without it.
-Prompt 'text' (and -Edit) asks the agent about the targeted items instead, as with Set-PcKey.
#>
function global:Add-PcMenuItem {
    param(
        [Parameter(Position = 0)][string]$Title,
        [Parameter(Position = 1)]$Do,
        [string[]]$Extension,
        [switch]$File,
        [switch]$Directory,
        [switch]$Separator,
        [string]$Prompt,
        [switch]$Edit,
        [switch]$Silent,
        [switch]$Terminal,
        [string]$Before,
        [string]$After,
        [string[]]$Provider,
        [string[]]$Path,
        [string[]]$Tag
    )
    $what = if ($Separator) { 'Add-PcMenuItem -Separator' } else { "Add-PcMenuItem '$Title'" }
    if ($Before -and $After) { $__pcKeys.errors.Add("${what}: give -Before or -After, not both."); return }
    if ($Separator) { $b = @{ separator = $true } }
    else {
        if (-not $Title) { $__pcKeys.errors.Add('Add-PcMenuItem: a title is needed.'); return }
        $b = __pcBinding $Do $what $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
        if (-not $b) { return }
        $b.title = $Title; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
        $b.ext = @(foreach ($x in @($Extension)) { if ($x) { $x.TrimStart('.').ToLowerInvariant() } })
        $b.target = if ($Directory) { 'dir' } elseif ($File -or $b.ext.Count) { 'file' } else { 'all' }
    }
    $s = __pcScope $Provider $Path $PSBoundParameters
    if ($s) { $b.scope = $s }
    __pcAddListEntry $__pcKeys.menu $b $(if ($Separator) { $null } else { $Title }) $Before $After $what 'menu entry'
}

# Puts an entry (menu or toolbar) into its list: next to the -Before / -After anchor (moving an existing
# entry of the same title), else in place of the entry with that title, else at the end.
function global:__pcAddListEntry($List, $Entry, [string]$Title, [string]$Before, [string]$After, [string]$What, [string]$Noun) {
    $own = if ($Title) { __pcFindIndex $List 'title' $Title (__pcScopeKey $Entry.scope) } else { -1 }
    $anchor = if ($Before) { $Before } else { $After }
    if ($anchor -and -not [string]::Equals($anchor, $Title, [StringComparison]::OrdinalIgnoreCase)) {
        if ((__pcFindIndex $List 'title' $anchor) -ge 0) {
            if ($own -ge 0) { $List.RemoveAt($own) }
            $at = __pcFindIndex $List 'title' $anchor
            $List.Insert($(if ($After) { $at + 1 } else { $at }), $Entry)
            return
        }
        $__pcKeys.errors.Add("${What}: no $Noun '$anchor' to place it next to.")
    }
    if ($own -ge 0) { $List[$own] = $Entry } else { $List.Add($Entry) }
}

<#
.SYNOPSIS
Adds a button to the toolbar in the title bar. -Icon names one of the app's icons (back, forward, find,
pack, unpack, refresh, …; "View default key mappings" lists them) or is a character or emoji; without it a
UI action gets its own icon. -Tooltip adds to the hover text. Settings chooses icons, icons and text, or text.
An item with the title of an existing one replaces it in place; -Before / -After 'Title' place it (or a
separator) next to an existing item instead, as with Add-PcMenuItem.
#>
function global:Add-PcToolbarItem {
    param(
        [Parameter(Position = 0)][string]$Title,
        [Parameter(Position = 1)]$Do,
        [string]$Icon,
        [string]$Tooltip,
        [switch]$Separator,
        [string]$Prompt,
        [switch]$Edit,
        [switch]$Silent,
        [switch]$Terminal,
        [string]$Before,
        [string]$After
    )
    $what = if ($Separator) { 'Add-PcToolbarItem -Separator' } else { "Add-PcToolbarItem '$Title'" }
    if ($Before -and $After) { $__pcKeys.errors.Add("${what}: give -Before or -After, not both."); return }
    if ($Separator) { $b = @{ separator = $true } }
    else {
        if (-not $Title) { $__pcKeys.errors.Add('Add-PcToolbarItem: a title is needed.'); return }
        $b = __pcBinding $Do $what $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
        if (-not $b) { return }
        $b.title = $Title; $b.icon = $Icon; $b.tooltip = $Tooltip; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
    }
    __pcAddListEntry $__pcKeys.toolbar $b $(if ($Separator) { $null } else { $Title }) $Before $After $what 'toolbar item'
}

<#
.SYNOPSIS
Removes toolbar items by title, for example ones the default keys.ps1 adds.
#>
function global:Remove-PcToolbarItem {
    param([Parameter(Mandatory, Position = 0)][string[]]$Title)
    foreach ($t in $Title) {
        $i = __pcFindIndex $__pcKeys.toolbar 'title' $t
        if ($i -ge 0) { $__pcKeys.toolbar.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcToolbarItem: no toolbar item '$t'.") }
    }
}

<#
.SYNOPSIS
Removes right-click menu entries by title, for example ones the default keys.ps1 adds.
#>
function global:Remove-PcMenuItem {
    param([Parameter(Mandatory, Position = 0)][string[]]$Title, [string[]]$Provider, [string[]]$Path, [string[]]$Tag)
    $k = __pcScopeKey (__pcScope $Provider $Path $PSBoundParameters)
    foreach ($t in $Title) {
        $i = __pcFindIndex $__pcKeys.menu 'title' $t $k
        if ($i -ge 0) { $__pcKeys.menu.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcMenuItem: no menu entry '$t'.") }
    }
}

<#
.SYNOPSIS
Adds an entry to the directory hotlist (Ctrl+D), in its own section after the user's folders. -Path is one
folder (any provider: C:\Logs, HKCU:\Software, Bookmarks:\). -Items { … } lists entries each time the
hotlist opens, under the title as a heading: it runs in the listing pool (so it sees the plugin's functions,
not the user's session), all of them within 3 s, and returns paths, or objects with Path (or FullName) and
optional Name and Icon; at most 50. -Icon names one of the app's icons (as Add-PcToolbarItem). An entry
with the title of an existing one replaces it; -Before / -After 'Title' place it next to an existing entry.
#>
function global:Add-PcHotlistItem {
    param(
        [Parameter(Position = 0)][string]$Title,
        [Parameter(Position = 1)][string]$Path,
        [scriptblock]$Items,
        [string]$Icon,
        [string]$Before,
        [string]$After
    )
    $what = "Add-PcHotlistItem '$Title'"
    if (-not $Title) { $__pcKeys.errors.Add('Add-PcHotlistItem: a title is needed.'); return }
    if ($Before -and $After) { $__pcKeys.errors.Add("${what}: give -Before or -After, not both."); return }
    if ($Items -and $Path) { $__pcKeys.errors.Add("${what}: give -Path or -Items, not both."); return }
    $e = if ($Items) { @{ title = $Title; script = $Items.ToString().Trim() } }
    elseif ($Path -and $Path.Trim()) { @{ title = $Title; path = $Path.Trim() } }
    else { $__pcKeys.errors.Add("${what}: give a -Path or -Items { … }."); return }
    if ($Icon) { $e.icon = $Icon }
    __pcAddListEntry $__pcKeys.hotlist $e $Title $Before $After $what 'hotlist entry'
}

<#
.SYNOPSIS
Removes directory hotlist entries by title, for example ones a plugin adds.
#>
function global:Remove-PcHotlistItem {
    param([Parameter(Mandatory, Position = 0)][string[]]$Title)
    foreach ($t in $Title) {
        $i = __pcFindIndex $__pcKeys.hotlist 'title' $t
        if ($i -ge 0) { $__pcKeys.hotlist.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcHotlistItem: no hotlist entry '$t'.") }
    }
}

<#
.SYNOPSIS
Drops everything defined so far (the defaults, when called from your keys.ps1): with -Keys, -Commands,
-Menu, -Toolbar or -Hotlist only that part.
#>
function global:Clear-PcKeys {
    param([switch]$Keys, [switch]$Commands, [switch]$Menu, [switch]$Toolbar, [switch]$Hotlist)
    $all = -not ($Keys -or $Commands -or $Menu -or $Toolbar -or $Hotlist)
    if ($all -or $Keys) { $__pcKeys.keys.Clear() }
    if ($all -or $Commands) { $__pcKeys.commands.Clear() }
    if ($all -or $Menu) { $__pcKeys.menu.Clear() }
    if ($all -or $Toolbar) { $__pcKeys.toolbar.Clear() }
    if ($all -or $Hotlist) { $__pcKeys.hotlist.Clear() }
}
