# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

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
        colors   = [Collections.Generic.List[object]]::new()
        errors   = [Collections.Generic.List[string]]::new()
        # The exception type of each error that came from one, by the error's text.
        types    = @{}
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
# '' = unscoped) only an entry of that scope counts; without it ($null) any scope does. With $Menu (menu entries;
# '' = the top level) only an entry of that submenu counts; without it ($null) any does.
function global:__pcFindIndex($List, [string]$Field, [string]$Value, $ScopeKey = $null, $Menu = $null) {
    for ($i = 0; $i -lt $List.Count; $i++) {
        if ($null -ne $ScopeKey -and (__pcScopeKey $List[$i].scope) -ne $ScopeKey) { continue }
        if ($null -ne $Menu -and -not [string]::Equals("$($List[$i].menu)", $Menu, [StringComparison]::OrdinalIgnoreCase)) { continue }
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
-Menu 'Resize' puts the entry (or a separator) into the submenu of that title, which shows where its first
entry is; titles need to be unique within their submenu only. -Before / -After may name a submenu.
#>
function global:Add-PcMenuItem {
    param(
        [Parameter(Position = 0)][string]$Title,
        [Parameter(Position = 1)]$Do,
        [string]$Menu,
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
    if ($Menu) { $b.menu = $Menu }
    $s = __pcScope $Provider $Path $PSBoundParameters
    if ($s) { $b.scope = $s }
    __pcAddListEntry $__pcKeys.menu $b $(if ($Separator) { $null } else { $Title }) $Before $After $what 'menu entry' "$Menu"
}

# Puts an entry (menu or toolbar) into its list: next to the -Before / -After anchor (moving an existing
# entry of the same title), else in place of the entry with that title, else at the end. $Menu (menu entries: ''
# or a submenu's title) is where titles are unique; an anchor may be an entry or a submenu (its first entry).
function global:__pcAddListEntry($List, $Entry, [string]$Title, [string]$Before, [string]$After, [string]$What, [string]$Noun, $Menu = $null) {
    $own = if ($Title) { __pcFindIndex $List 'title' $Title (__pcScopeKey $Entry.scope) $Menu } else { -1 }
    $anchor = if ($Before) { $Before } else { $After }
    if ($anchor -and -not [string]::Equals($anchor, $Title, [StringComparison]::OrdinalIgnoreCase)) {
        if ((__pcFindAnchor $List $anchor $Menu) -ge 0) {
            if ($own -ge 0) { $List.RemoveAt($own) }
            $at = __pcFindAnchor $List $anchor $Menu
            # After a submenu: after its last entry.
            if ($After -and $null -ne $Menu -and $List[$at].menu -and [string]::Equals($List[$at].menu, $anchor, [StringComparison]::OrdinalIgnoreCase)) {
                while ($at + 1 -lt $List.Count -and [string]::Equals("$($List[$at + 1].menu)", $anchor, [StringComparison]::OrdinalIgnoreCase)) { $at++ }
            }
            $List.Insert($(if ($After) { $at + 1 } else { $at }), $Entry)
            return
        }
        $__pcKeys.errors.Add("${What}: no $Noun '$anchor' to place it next to.")
    }
    if ($own -ge 0) { $List[$own] = $Entry; return }
    # A new entry of a submenu that has entries goes after its last one.
    if ($Menu) {
        for ($i = $List.Count - 1; $i -ge 0; $i--) {
            if ([string]::Equals("$($List[$i].menu)", $Menu, [StringComparison]::OrdinalIgnoreCase)) {
                $List.Insert($i + 1, $Entry)
                return
            }
        }
    }
    $List.Add($Entry)
}

# Where an anchor is: an entry of that title (in the same submenu first, then anywhere), else for menu entries the
# first entry of the submenu of that title; -1 when none.
function global:__pcFindAnchor($List, [string]$Anchor, $Menu) {
    if ($null -ne $Menu) {
        $i = __pcFindIndex $List 'title' $Anchor $null $Menu
        if ($i -ge 0) { return $i }
    }
    $i = __pcFindIndex $List 'title' $Anchor
    if ($i -ge 0 -or $null -eq $Menu) { return $i }
    __pcFindIndex $List 'menu' $Anchor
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
Removes right-click menu entries by title, for example ones the default keys.ps1 adds. With -Menu, the entries
of that submenu; -Menu alone removes the whole submenu.
#>
function global:Remove-PcMenuItem {
    param([Parameter(Position = 0)][string[]]$Title, [string]$Menu, [string[]]$Provider, [string[]]$Path, [string[]]$Tag)
    $k = __pcScopeKey (__pcScope $Provider $Path $PSBoundParameters)
    if (-not $Title) {
        if (-not $Menu) { $__pcKeys.errors.Add('Remove-PcMenuItem: give a title or -Menu.'); return }
        $gone = 0
        for ($i = $__pcKeys.menu.Count - 1; $i -ge 0; $i--) {
            $e = $__pcKeys.menu[$i]
            if ([string]::Equals("$($e.menu)", $Menu, [StringComparison]::OrdinalIgnoreCase) -and (__pcScopeKey $e.scope) -eq $k) { $__pcKeys.menu.RemoveAt($i); $gone++ }
        }
        if (-not $gone) { $__pcKeys.errors.Add("Remove-PcMenuItem: no submenu '$Menu'.") }
        return
    }
    foreach ($t in $Title) {
        $i = __pcFindIndex $__pcKeys.menu 'title' $t $k "$Menu"
        if ($i -ge 0) { $__pcKeys.menu.RemoveAt($i) }
        elseif ($Menu) { $__pcKeys.errors.Add("Remove-PcMenuItem: no menu entry '$t' in '$Menu'.") }
        else { $__pcKeys.errors.Add("Remove-PcMenuItem: no menu entry '$t'.") }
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

# ---------------------------------------------------------------- file colours (#197)
# Set-PcColor rules are sent with the key mappings ($__pcKeys.colors) and matched in the app, per item, without a
# round trip. Every matching rule adds to the style, property by property; a later rule wins, and a scoped rule
# (-Provider / -Path / -Tag) wins over an unscoped one. Register-PcColor's script results come after them.

# Attribute names or letters as the letters listings carry (r h s a l), each once; $null (with an error) if unknown.
function global:__pcColorAttributes([string[]]$Attribute, [string]$What) {
    $map = @{ readonly = 'r'; r = 'r'; hidden = 'h'; h = 'h'; system = 's'; s = 's'; archive = 'a'; a = 'a'; reparsepoint = 'l'; link = 'l'; l = 'l' }
    $out = ''
    foreach ($x in @($Attribute)) {
        foreach ($part in "$x".Split(',', [StringSplitOptions]::RemoveEmptyEntries)) {
            $l = $map[$part.Trim().ToLowerInvariant()]
            if (-not $l) { $__pcKeys.errors.Add("${What}: '$($part.Trim())' is not an attribute (ReadOnly, Hidden, System, Archive, ReparsePoint)."); return $null }
            if (-not $out.Contains($l)) { $out += $l }
        }
    }
    $out
}

# An age as milliseconds: a [timespan], a number of days, or text like 30d, 12h, 90m, 2w, 1y (also 1.5d); $null
# (with an error) if it is none of those.
function global:__pcColorAge($Value, [string]$What, [string]$Name) {
    $v = if ($Value -is [psobject]) { $Value.psobject.BaseObject } else { $Value }
    if ($v -is [timespan]) { return [long]$v.TotalMilliseconds }
    if ($v -is [int] -or $v -is [long] -or $v -is [double] -or $v -is [decimal]) { return [long]([double]$v * 86400000) }
    $t = "$v".Trim()
    if ($t -match '^(\d+(?:\.\d+)?)\s*(s|m|h|d|w|y)?$') {
        $unit = @{ s = 1000; m = 60000; h = 3600000; d = 86400000; w = 604800000; y = 31557600000 }[$(if ($Matches[2]) { $Matches[2] } else { 'd' })]
        return [long]([double]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture) * $unit)
    }
    $span = [timespan]::Zero
    if ([timespan]::TryParse($t, [Globalization.CultureInfo]::InvariantCulture, [ref]$span)) { return [long]$span.TotalMilliseconds }
    $__pcKeys.errors.Add("${What}: -$Name '$t' is not an age (30d, 12h, 90m, 2w, 1y, a number of days or a [timespan]).")
    $null
}

# What a rule matches, as text: its patterns, else its conditions (Test-PcPlugin, Remove-PcColor's messages).
function global:__pcColorLabel($Rule) {
    $parts = [Collections.Generic.List[string]]::new()
    if ($Rule.pattern.Count) { $parts.Add(($Rule.pattern -join ', ')) }
    if ($Rule.target -eq 'dir') { $parts.Add('-Directory') } elseif ($Rule.target -eq 'file') { $parts.Add('-File') }
    if ($Rule.attr) { $parts.Add("-Attribute $($Rule.attr)") }
    foreach ($k in 'larger', 'smaller', 'older', 'newer') { if ($Rule.ContainsKey($k)) { $parts.Add("-$k") } }
    if ($parts.Count -eq 0) { '*' } else { $parts -join ' ' }
}

<#
.SYNOPSIS
Colours files and folders in the panels, the gallery and the list popup. The items match by name wildcards
('*.ps1', 'README*', several allowed; none = every item) and optionally -Directory / -File, -Attribute (Hidden,
ReadOnly, System, Archive, ReparsePoint: all must be set), -LargerThan / -SmallerThan (bytes: 1GB) and
-OlderThan / -NewerThan (last write: 30d, 12h, 2w, a [timespan]). The colour is a design-system name (yellow,
orange, red, pink, purple, green, blue), an ANSI name (brightRed…), #rrggbb, an escape sequence
("$($PSStyle.Foreground.Cyan)") or default (none); -Bold, -Italic, -Dim, -Strike add to it, -NoBold… take away.
Every matching rule adds to an item's style, property by property: a later rule wins, a scoped one (-Provider,
-Path, -Tag) wins over an unscoped one, and plugins' Register-PcColor scripts come last.
#>
function global:Set-PcColor {
    param(
        [Parameter(Position = 0)][string[]]$Pattern,
        [Parameter(Position = 1)][string]$Color,
        [switch]$Bold,
        [switch]$Italic,
        [switch]$Dim,
        [switch]$Strike,
        [switch]$NoBold,
        [switch]$NoItalic,
        [switch]$NoDim,
        [switch]$NoStrike,
        [switch]$Directory,
        [switch]$File,
        [string[]]$Attribute,
        [Nullable[long]]$LargerThan,
        [Nullable[long]]$SmallerThan,
        $OlderThan,
        $NewerThan,
        [string[]]$Provider,
        [string[]]$Path,
        [string[]]$Tag
    )
    # Set-PcColor -Directory blue: without a -Color, a lone "pattern" that is a colour (no wildcard, no dot) is one.
    if (-not $PSBoundParameters.ContainsKey('Color') -and @($Pattern).Count -eq 1 -and "$Pattern" -notmatch '[*?.]') {
        $st = $null
        if (-not [PwshCommander.Bridge.PcStyle]::TryParse("$Pattern", [ref]$st)) { $Color = "$Pattern"; $PSBoundParameters['Color'] = $Color; $Pattern = @() }
    }
    $what = "Set-PcColor $(if ($Pattern) { "'$($Pattern -join "', '")'" } else { '' })".TrimEnd()
    if ($Directory -and $File) { $__pcKeys.errors.Add("${what}: give -Directory or -File, not both."); return }
    $style = @{}
    if ($PSBoundParameters.ContainsKey('Color') -and $Color) {
        # TryParse, not a try/catch: the loader reports every new $Error entry, caught or not.
        $st = $null
        $err = [PwshCommander.Bridge.PcStyle]::TryParse($Color, [ref]$st)
        if ($err) { $__pcKeys.errors.Add("${what}: $err"); return }
        foreach ($k in 'c', 'b', 'i', 'd', 's') { if ($null -ne $st.$k) { $style[$k] = $st.$k } }
    }
    foreach ($p in @(@('b', $Bold, $NoBold, 'Bold'), @('i', $Italic, $NoItalic, 'Italic'), @('d', $Dim, $NoDim, 'Dim'), @('s', $Strike, $NoStrike, 'Strike'))) {
        if ($p[1] -and $p[2]) { $__pcKeys.errors.Add("${what}: give -$($p[3]) or -No$($p[3]), not both."); return }
        if ($p[1]) { $style[$p[0]] = $true } elseif ($p[2]) { $style[$p[0]] = $false }
    }
    if ($style.Count -eq 0) { $__pcKeys.errors.Add("${what}: give a colour or -Bold, -Italic, -Dim, -Strike."); return }
    $r = @{
        pattern = @(foreach ($x in @($Pattern)) { if ($x -and $x.Trim()) { $x.Trim() } })
        target  = if ($Directory) { 'dir' } elseif ($File) { 'file' } else { 'all' }
        style   = $style
    }
    if ($Attribute) {
        $a = __pcColorAttributes $Attribute $what
        if ($null -eq $a) { return }
        $r.attr = $a
    }
    # A Nullable[long] variable holds the long itself (no .Value).
    if ($null -ne $LargerThan) { $r.larger = [long]$LargerThan }
    if ($null -ne $SmallerThan) { $r.smaller = [long]$SmallerThan }
    foreach ($n in 'OlderThan', 'NewerThan') {
        if (-not $PSBoundParameters.ContainsKey($n)) { continue }
        $ms = __pcColorAge $PSBoundParameters[$n] $what $n
        if ($null -eq $ms) { return }
        $r[$n.Substring(0, 5).ToLowerInvariant()] = $ms
    }
    $s = __pcScope $Provider $Path $PSBoundParameters
    if ($s) { $r.scope = $s }
    $r.label = __pcColorLabel $r
    $__pcKeys.colors.Add($r)
}

# A colour rule from the colour dialog or Add-PcColorRule: @{ Line (the Set-PcColor line for keys.ps1); Command
# (the Add-PcColorRule command that adds it); Errors (Set-PcColor's, checked against a scratch set) }. Here, not in
# init.ps1: the dialog's preview and OK run in the listing pool.
function global:__pcColorRule([string[]]$Pattern, [string]$Color, [switch]$Bold, [switch]$Italic, [switch]$Dim, [switch]$Strike, [switch]$Directory, [switch]$File) {
    $q = { param($s) [PwshCommander.Bridge.Engine]::Quote([string]$s) }
    $pats = @(foreach ($x in @($Pattern)) { foreach ($p in "$x".Split(',')) { if ($p.Trim()) { $p.Trim() } } })
    $Color = "$Color".Trim()
    $set = @{}
    $words = [Collections.Generic.List[string]]::new()
    if ($pats.Count) { $set.Pattern = $pats; $words.Add((($pats | ForEach-Object { & $q $_ }) -join ', ')) }
    if ($Color -and $Color -ne 'none') { $set.Color = $Color; $words.Add("-Color $(& $q $Color)") }
    foreach ($n in 'Bold', 'Italic', 'Dim', 'Strike', 'Directory', 'File') {
        if ((Get-Variable -Name $n -ValueOnly)) { $set[$n] = $true; $words.Add("-$n") }
    }
    $saved = $global:__pcKeys
    __pcResetKeys
    try {
        Set-PcColor @set
        $errors = @($global:__pcKeys.errors)
    }
    finally { $global:__pcKeys = $saved }
    $tail = $words -join ' '
    @{
        Line    = "Set-PcColor $tail".TrimEnd()
        Command = "Add-PcColorRule $tail".TrimEnd()
        Errors  = $errors
    }
}

# The colour dialog's values (Show-PcColorDialog) as a rule.
function global:__pcColorRuleFromValues($Values) {
    $color = if ("$($Values.Other)".Trim()) { "$($Values.Other)".Trim() } else { [string]$Values.Color }
    __pcColorRule -Pattern ([string]$Values.Pattern) -Color $color -Bold:([bool]$Values.Bold) -Italic:([bool]$Values.Italic) `
        -Dim:([bool]$Values.Dim) -Strike:([bool]$Values.Strike) -Directory:($Values.Kind -eq 'Folders') -File:($Values.Kind -eq 'Files')
}

<#
.SYNOPSIS
Removes colour rules, for example ones the default keys.ps1 or a plugin adds: Remove-PcColor '*.zip' takes the
pattern out of every rule of that scope (-Provider / -Path / -Tag) and condition (-Directory / -File /
-Attribute) that has it, and a rule left without patterns goes. Without patterns it removes the rules that have
none, with the same scope and conditions (Remove-PcColor -Directory).
#>
function global:Remove-PcColor {
    param(
        [Parameter(Position = 0)][string[]]$Pattern,
        [switch]$Directory,
        [switch]$File,
        [string[]]$Attribute,
        [string[]]$Provider,
        [string[]]$Path,
        [string[]]$Tag
    )
    $what = "Remove-PcColor $(if ($Pattern) { "'$($Pattern -join "', '")'" } else { '' })".TrimEnd()
    $k = __pcScopeKey (__pcScope $Provider $Path $PSBoundParameters)
    # Not $target: that is a selection variable of the session (the other panel's folder).
    $kind = if ($Directory) { 'dir' } elseif ($File) { 'file' } else { 'all' }
    $attr = if ($Attribute) { __pcColorAttributes $Attribute $what } else { '' }
    if ($null -eq $attr) { return }
    $sorted = { param($t) (@($t.ToCharArray()) | Sort-Object) -join '' }
    $want = @(foreach ($x in @($Pattern)) { if ($x -and $x.Trim()) { $x.Trim() } })
    $removed = $false
    for ($i = $__pcKeys.colors.Count - 1; $i -ge 0; $i--) {
        $r = $__pcKeys.colors[$i]
        if ($r.target -ne $kind -or (& $sorted "$($r.attr)") -ne (& $sorted $attr) -or (__pcScopeKey $r.scope) -ne $k) { continue }
        if ($want.Count -eq 0) {
            if ($r.pattern.Count -eq 0) { $__pcKeys.colors.RemoveAt($i); $removed = $true }
            continue
        }
        $left = @($r.pattern | Where-Object { $p = $_; -not ($want | Where-Object { [string]::Equals($_, $p, [StringComparison]::OrdinalIgnoreCase) }) })
        if ($left.Count -eq $r.pattern.Count) { continue }
        $removed = $true
        if ($left.Count -eq 0) { $__pcKeys.colors.RemoveAt($i) }
        else {
            $copy = @{} + $r
            $copy.pattern = $left
            $copy.label = __pcColorLabel $copy
            $__pcKeys.colors[$i] = $copy
        }
    }
    if (-not $removed) { $__pcKeys.errors.Add("${what}: no colour rule to remove.") }
}

<#
.SYNOPSIS
Drops everything defined so far (the defaults, when called from your keys.ps1): with -Keys, -Commands,
-Menu, -Toolbar, -Hotlist or -Colors only that part.
#>
function global:Clear-PcKeys {
    param([switch]$Keys, [switch]$Commands, [switch]$Menu, [switch]$Toolbar, [switch]$Hotlist, [switch]$Colors)
    $all = -not ($Keys -or $Commands -or $Menu -or $Toolbar -or $Hotlist -or $Colors)
    if ($all -or $Keys) { $__pcKeys.keys.Clear() }
    if ($all -or $Commands) { $__pcKeys.commands.Clear() }
    if ($all -or $Menu) { $__pcKeys.menu.Clear() }
    if ($all -or $Toolbar) { $__pcKeys.toolbar.Clear() }
    if ($all -or $Hotlist) { $__pcKeys.hotlist.Clear() }
    if ($all -or $Colors) { $__pcKeys.colors.Clear() }
}
