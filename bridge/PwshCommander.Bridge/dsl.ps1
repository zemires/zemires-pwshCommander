# pwshCommander key-mapping DSL (keys.ps1 and plugins): Set-PcKey, Add-PcCommand, Add-PcMenuItem…
# Dot-sourced by init.ps1 (the main session), pool.ps1 (every listing runspace) and the administrator helper,
# so plugins can call these functions everywhere; only the main session publishes the result (Publish-PcKeys).

# ---------------------------------------------------------------- key mappings and context menu (keys.ps1)
# Two files are dot-sourced at global scope and call the functions below: the app's default keys.ps1
# (resources, replaced on update), then the user's keys.ps1 ($env:PWSHCMD_KEYS), which adds to it,
# overrides it (a later Set-PcKey / Add-PcCommand / Add-PcMenuItem / Add-PcToolbarItem of the same chord,
# name or title wins) or removes from it (Remove-PcKey / Remove-PcCommand / Remove-PcMenuItem /
# Remove-PcToolbarItem, Clear-PcKeys).
# Publish-PcKeys sends the result to the app. A binding is a UI action id / command name (string) or
# PowerShell (scriptblock, sent as text and run in this session, so functions defined in keys.ps1 are
# available to it).


function global:Reset-PcKeys {
    $global:__pcKeys = @{
        keys     = [Collections.Generic.List[object]]::new()
        commands = [Collections.Generic.List[object]]::new()
        menu     = [Collections.Generic.List[object]]::new()
        toolbar  = [Collections.Generic.List[object]]::new()
        errors   = [Collections.Generic.List[string]]::new()
    }
}

# What a key or menu entry does: an action or command name, a { scriptblock }, or an agent prompt
# (-Prompt; -Edit puts it in the agent's input instead of sending it). A mistake is added to the errors and
# gives $null: no throw, since the loader also reports every new $Error entry, caught or not.
function global:ConvertTo-PcBinding($Do, [string]$What, [string]$Prompt, [switch]$Edit, [switch]$HasPrompt) {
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

# -Provider / -Path of a key, command or menu entry: @{ provider = @(…); path = @(…) }, or $null (everywhere).
# $Bound is the caller's $PSBoundParameters: a parameter given with nothing in it (-Path $env:Unset) is an
# error, so the entry is not added at all instead of applying everywhere.
function global:ConvertTo-PcScope([string[]]$Provider, [string[]]$Path, $Bound) {
    $p = @(foreach ($x in @($Provider)) { if ($x -and $x.Trim()) { $x.Trim() } })
    $q = @(foreach ($x in @($Path)) { if ($x -and $x.Trim()) { $x.Trim() } })
    if ($Bound -and $Bound.ContainsKey('Provider') -and $p.Count -eq 0) { throw '-Provider is empty: give a provider name, or leave -Provider out.' }
    if ($Bound -and $Bound.ContainsKey('Path') -and $q.Count -eq 0) { throw '-Path is empty: give a folder or wildcard, or leave -Path out.' }
    if ($p.Count -eq 0 -and $q.Count -eq 0) { return $null }
    @{ provider = $p; path = $q }
}

# A scope as text for comparing two: case-insensitive, order-free, '' for none.
function global:Get-PcScopeKey($Scope) {
    if (-not $Scope) { return '' }
    $p = @($Scope.provider | ForEach-Object { "$_".ToLowerInvariant() } | Sort-Object)
    $q = @($Scope.path | ForEach-Object { "$_".ToLowerInvariant().Replace('/', '\').TrimEnd('\') } | Sort-Object)
    ($p -join '|') + '#' + ($q -join '|')
}

<#
.SYNOPSIS
Binds a key chord (F5, Shift+F12, Ctrl+Q, Alt+X, Ctrl+Shift+Enter…) to a UI action, a command
defined with Add-PcCommand or Add-PcPrompt, or a PowerShell scriptblock. The selection variables ($sel,
$selPaths, $cur, $other, $otherPaths, $target, $source) are available to the scriptblock.
-Prompt 'text' sends the text to the agent instead (it sees the selection and the panels); with -Edit it
is put in the agent's input to finish first.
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
        [string[]]$Provider,
        [string[]]$Path
    )
    if (-not (Test-PcChord $Chord 'Set-PcKey')) { return }
    $b = ConvertTo-PcBinding $Do "Set-PcKey $Chord" $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
    if (-not $b) { return }
    $b.chord = $Chord; $b.title = $Title; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
    $s = ConvertTo-PcScope $Provider $Path $PSBoundParameters
    if ($s) { $b.scope = $s }
    $__pcKeys.keys.Add($b)
}

function global:Test-PcChord([string]$Chord, [string]$What) {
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
    param([Parameter(Mandatory, Position = 0)][string[]]$Chord, [string[]]$Provider, [string[]]$Path)
    # Sent as an entry, so the app applies it in order and compares chords in its normalized form; with
    # -Provider / -Path it unbinds only the key of that scope.
    $s = ConvertTo-PcScope $Provider $Path $PSBoundParameters
    foreach ($c in $Chord) {
        if (-not (Test-PcChord $c 'Remove-PcKey')) { continue }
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
        [string[]]$Path
    )
    $c = @{ name = $Name; title = $Title; script = $Script.ToString().Trim(); silent = [bool]$Silent; terminal = [bool]$Terminal }
    $s = ConvertTo-PcScope $Provider $Path $PSBoundParameters
    if ($s) { $c.scope = $s }
    $i = Find-PcIndex $__pcKeys.commands 'name' $Name (Get-PcScopeKey $s)
    if ($i -ge 0) { $__pcKeys.commands[$i] = $c } else { $__pcKeys.commands.Add($c) }
}

<#
.SYNOPSIS
Removes named commands, for example ones the default keys.ps1 defines.
#>
function global:Remove-PcCommand {
    param([Parameter(Mandatory, Position = 0)][string[]]$Name, [string[]]$Provider, [string[]]$Path)
    $k = Get-PcScopeKey (ConvertTo-PcScope $Provider $Path $PSBoundParameters)
    foreach ($n in $Name) {
        $i = Find-PcIndex $__pcKeys.commands 'name' $n $k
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
        [string[]]$Path
    )
    $c = ConvertTo-PcBinding $null "Add-PcPrompt $Name" $Prompt -Edit:$Edit -HasPrompt
    if (-not $c) { return }
    $c.name = $Name; $c.title = $Title
    $s = ConvertTo-PcScope $Provider $Path $PSBoundParameters
    if ($s) { $c.scope = $s }
    $i = Find-PcIndex $__pcKeys.commands 'name' $Name (Get-PcScopeKey $s)
    if ($i -ge 0) { $__pcKeys.commands[$i] = $c } else { $__pcKeys.commands.Add($c) }
}

# Index of the first entry whose $Field equals $Value (case-insensitive), else -1. With $ScopeKey (Get-PcScopeKey;
# '' = unscoped) only an entry of that scope counts; without it ($null) any scope does.
function global:Find-PcIndex($List, [string]$Field, [string]$Value, $ScopeKey = $null) {
    for ($i = 0; $i -lt $List.Count; $i++) {
        if ($null -ne $ScopeKey -and (Get-PcScopeKey $List[$i].scope) -ne $ScopeKey) { continue }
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
        [string[]]$Path
    )
    $what = if ($Separator) { 'Add-PcMenuItem -Separator' } else { "Add-PcMenuItem '$Title'" }
    if ($Before -and $After) { $__pcKeys.errors.Add("${what}: give -Before or -After, not both."); return }
    if ($Separator) { $b = @{ separator = $true } }
    else {
        if (-not $Title) { $__pcKeys.errors.Add('Add-PcMenuItem: a title is needed.'); return }
        $b = ConvertTo-PcBinding $Do $what $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
        if (-not $b) { return }
        $b.title = $Title; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
        $b.ext = @(foreach ($x in @($Extension)) { if ($x) { $x.TrimStart('.').ToLowerInvariant() } })
        $b.target = if ($Directory) { 'dir' } elseif ($File -or $b.ext.Count) { 'file' } else { 'all' }
    }
    $s = ConvertTo-PcScope $Provider $Path $PSBoundParameters
    if ($s) { $b.scope = $s }
    Add-PcListEntry $__pcKeys.menu $b $(if ($Separator) { $null } else { $Title }) $Before $After $what 'menu entry'
}

# Puts an entry (menu or toolbar) into its list: next to the -Before / -After anchor (moving an existing
# entry of the same title), else in place of the entry with that title, else at the end.
function global:Add-PcListEntry($List, $Entry, [string]$Title, [string]$Before, [string]$After, [string]$What, [string]$Noun) {
    $own = if ($Title) { Find-PcIndex $List 'title' $Title (Get-PcScopeKey $Entry.scope) } else { -1 }
    $anchor = if ($Before) { $Before } else { $After }
    if ($anchor -and -not [string]::Equals($anchor, $Title, [StringComparison]::OrdinalIgnoreCase)) {
        if ((Find-PcIndex $List 'title' $anchor) -ge 0) {
            if ($own -ge 0) { $List.RemoveAt($own) }
            $at = Find-PcIndex $List 'title' $anchor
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
        $b = ConvertTo-PcBinding $Do $what $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
        if (-not $b) { return }
        $b.title = $Title; $b.icon = $Icon; $b.tooltip = $Tooltip; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
    }
    Add-PcListEntry $__pcKeys.toolbar $b $(if ($Separator) { $null } else { $Title }) $Before $After $what 'toolbar item'
}

<#
.SYNOPSIS
Removes toolbar items by title, for example ones the default keys.ps1 adds.
#>
function global:Remove-PcToolbarItem {
    param([Parameter(Mandatory, Position = 0)][string[]]$Title)
    foreach ($t in $Title) {
        $i = Find-PcIndex $__pcKeys.toolbar 'title' $t
        if ($i -ge 0) { $__pcKeys.toolbar.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcToolbarItem: no toolbar item '$t'.") }
    }
}

<#
.SYNOPSIS
Removes right-click menu entries by title, for example ones the default keys.ps1 adds.
#>
function global:Remove-PcMenuItem {
    param([Parameter(Mandatory, Position = 0)][string[]]$Title, [string[]]$Provider, [string[]]$Path)
    $k = Get-PcScopeKey (ConvertTo-PcScope $Provider $Path $PSBoundParameters)
    foreach ($t in $Title) {
        $i = Find-PcIndex $__pcKeys.menu 'title' $t $k
        if ($i -ge 0) { $__pcKeys.menu.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcMenuItem: no menu entry '$t'.") }
    }
}

<#
.SYNOPSIS
Drops everything defined so far (the defaults, when called from your keys.ps1): with -Keys, -Commands,
-Menu or -Toolbar only that part.
#>
function global:Clear-PcKeys {
    param([switch]$Keys, [switch]$Commands, [switch]$Menu, [switch]$Toolbar)
    $all = -not ($Keys -or $Commands -or $Menu -or $Toolbar)
    if ($all -or $Keys) { $__pcKeys.keys.Clear() }
    if ($all -or $Commands) { $__pcKeys.commands.Clear() }
    if ($all -or $Menu) { $__pcKeys.menu.Clear() }
    if ($all -or $Toolbar) { $__pcKeys.toolbar.Clear() }
}
