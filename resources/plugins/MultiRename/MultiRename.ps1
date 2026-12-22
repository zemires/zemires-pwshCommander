# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# MultiRename: Total Commander's multi-rename tool (#26), shipped with pwshCommander.
#
#   Ctrl+M / "Multi-rename…" (multirename): a dialog for the selection (or the cursor item) of a file-system panel or
#   of the list popup: name and extension masks ([N] [E] [P] [G] with ranges, the counter [C], date [YMD] and time
#   [hms], case [U] [L] [F] [n]), search and replace (plain or a regular expression), case, and a live preview.
#   OK types one Rename-PcItems line in the terminal; "Undo last rename" (multirename-undo) types Undo-PcRename.
#
# The planning and renaming are the bridge's public cmdlets (plugin API 1.5): Get-PcRenamePlan for the preview,
# Rename-PcItems for the rename (all or nothing, swaps included, with an undo log) and Undo-PcRename. The dialog's
# -Preview and -Command run in the background lane, where this plugin is loaded too.

# The cmdlets' parameters from the dialog's values (numbers arrive as doubles).
function Get-MultiRenameParameters {
    param($Values)
    @{
        NameMask      = [string]$Values.NameMask
        ExtMask       = [string]$Values.ExtMask
        Search        = [string]$Values.Search
        Replace       = [string]$Values.Replace
        Regex         = [bool]$Values.Regex
        Case          = [string]$Values.Case
        CounterStart  = [long]$Values.CounterStart
        CounterStep   = [long]$Values.CounterStep
        CounterDigits = [int]$Values.CounterDigits
    }
}

# Full paths of the dialog's items, in order (the counter's order).
function Get-MultiRenamePaths {
    param($Items)
    foreach ($item in $Items) {
        if ($item -is [System.IO.FileSystemInfo]) { $item.FullName } elseif ($null -ne $item) { "$item" }
    }
}

# The preview: old and new name per item, coloured by its status.
function Get-MultiRenamePreview {
    param($Values, $Items)
    $p = Get-MultiRenameParameters $Values
    $paths = @(Get-MultiRenamePaths $Items)
    if ($paths.Count -eq 0) { return }
    foreach ($row in Get-PcRenamePlan -LiteralPath $paths @p) {
        [pscustomobject]@{
            Name       = $row.Name
            'New name' = $row.NewName
            Note       = switch ($row.Status) { 'Rename' { '' } 'Unchanged' { 'unchanged' } default { $row.Message } }
            PcState    = switch ($row.Status) { 'Rename' { 'changed' } 'Unchanged' { 'muted' } default { 'error' } }
        }
    }
}

# OK: the Rename-PcItems line, with only the options that differ from the defaults. Every value is quoted with the
# app's Quote, which also doubles the typographic quotes PowerShell reads as quotes.
function Get-MultiRenameCommand {
    param($Values, $Items)
    $p = Get-MultiRenameParameters $Values
    $paths = @(Get-MultiRenamePaths $Items)
    $plan = @(Get-PcRenamePlan -LiteralPath $paths @p)
    $bad = @($plan | Where-Object { $_.Status -in 'Conflict', 'Invalid' })
    if ($bad.Count) {
        $first = $bad[0]
        throw "$($bad.Count) of $($plan.Count) items cannot be renamed ($($first.Name) → $($first.NewName): $($first.Message)). Change the masks first."
    }
    if (-not ($plan | Where-Object Status -EQ 'Rename')) { throw 'Nothing to rename: the new names are the same as the old ones.' }
    $q = { param($s) [PwshCommander.Bridge.Engine]::Quote($s) }
    # Up to three items by name; more as $selPaths, which holds the same items in the same order.
    $target = if ($paths.Count -le 3) { ($paths | ForEach-Object { & $q $_ }) -join ', ' } else { '$selPaths' }
    $line = @("Rename-PcItems -LiteralPath $target")
    if ($p.NameMask -cne '[N]') { $line += "-NameMask $(& $q $p.NameMask)" }
    if ($p.ExtMask -cne '[E]') { $line += "-ExtMask $(& $q $p.ExtMask)" }
    if ($p.Search) {
        $line += "-Search $(& $q $p.Search) -Replace $(& $q $p.Replace)"
        if ($p.Regex) { $line += '-Regex' }
    }
    if ($p.Case -ne 'Keep') { $line += "-Case $($p.Case)" }
    $counter = $p.NameMask + $p.ExtMask
    if ($counter -cmatch '\[C') {
        if ($p.CounterStart -ne 1) { $line += "-CounterStart $($p.CounterStart)" }
        if ($p.CounterStep -ne 1) { $line += "-CounterStep $($p.CounterStep)" }
        if ($p.CounterDigits -ne 1) { $line += "-CounterDigits $($p.CounterDigits)" }
    }
    $line -join ' '
}

$script:multiRenameNameInsert = @(
    @{ Text = '[N]'; Label = 'Name' }
    @{ Text = '[N1]'; Label = 'First character of the name' }
    @{ Text = '[N1-8]'; Label = 'Characters 1 to 8' }
    @{ Text = '[N2,5]'; Label = '5 characters from the 2nd' }
    @{ Text = '[N2-]'; Label = 'From the 2nd character to the end' }
    @{ Text = '[N-3-]'; Label = 'The last 3 characters' }
    @{ Text = '[E]'; Label = 'Extension' }
    @{ Text = '[P]'; Label = 'Parent folder' }
    @{ Text = '[G]'; Label = 'Grandparent folder' }
    @{ Text = '[C]'; Label = 'Counter' }
    @{ Text = '[C1+1:3]'; Label = 'Counter from 1, step 1, 3 digits' }
    @{ Text = '[YMD]'; Label = 'Date modified (yyyyMMdd)' }
    @{ Text = '[hms]'; Label = 'Time modified (HHmmss)' }
    @{ Text = '[Y]'; Label = 'Year' }
    @{ Text = '[M]'; Label = 'Month' }
    @{ Text = '[D]'; Label = 'Day' }
    @{ Text = '[U]'; Label = 'UPPER CASE from here' }
    @{ Text = '[L]'; Label = 'lower case from here' }
    @{ Text = '[F]'; Label = 'First Letters Upper from here' }
    @{ Text = '[n]'; Label = 'Case as it is from here' }
    @{ Text = '[[]'; Label = 'The character [' }
    @{ Text = '[]]'; Label = 'The character ]' }
)

$script:multiRenameExtInsert = @(
    @{ Text = '[E]'; Label = 'Extension' }
    @{ Text = '[E1-3]'; Label = 'Characters 1 to 3 of the extension' }
    @{ Text = '[N]'; Label = 'Name' }
    @{ Text = '[C]'; Label = 'Counter' }
    @{ Text = '[U]'; Label = 'UPPER CASE from here' }
    @{ Text = '[L]'; Label = 'lower case from here' }
)

# Shows the dialog for the selection ($sel: the active panel's, or the list popup's items).
function Show-PcMultiRename {
    $items = @($sel)
    if ($items.Count -eq 0) { throw 'Multi-rename: select the files and folders to rename.' }
    Show-PcDialog -Title "Multi-rename ($($items.Count) item$(if ($items.Count -ne 1) { 's' }))" -OkLabel 'Rename' -Items $items -Fields @(
        @{ Name = 'NameMask'; Label = '&Name mask'; Default = '[N]'; Insert = $script:multiRenameNameInsert }
        @{ Name = 'ExtMask'; Label = '&Extension mask'; Default = '[E]'; Insert = $script:multiRenameExtInsert }
        @{ Name = 'Search'; Label = '&Search for' }
        @{ Name = 'Replace'; Label = 'Replace &with'; Inline = $true }
        @{ Name = 'Regex'; Label = '&Regular expression'; Type = 'Bool' }
        @{ Name = 'Case'; Label = '&Case'; Type = 'Choice'; Options = 'Keep', 'Lower', 'Upper', 'Title', 'First'; Inline = $true }
        @{ Name = 'CounterStart'; Label = 'Coun&ter start'; Type = 'Number'; Default = 1 }
        @{ Name = 'CounterStep'; Label = 'Ste&p'; Type = 'Number'; Default = 1; Inline = $true }
        @{ Name = 'CounterDigits'; Label = '&Digits'; Type = 'Number'; Default = 1; Min = 1; Max = 18; Inline = $true }
    ) -Preview {
        param($Values, $Items)
        Get-MultiRenamePreview $Values $Items
    } -Command {
        param($Values, $Items)
        Get-MultiRenameCommand $Values $Items
    }
}

Add-PcCommand multirename { Show-PcMultiRename } -Title 'Multi-rename…' -Silent -Provider FileSystem
Add-PcCommand multirename-undo { Undo-PcRename } -Title 'Undo last rename'
Set-PcKey Ctrl+M multirename -Provider FileSystem
Add-PcMenuItem 'Multi-rename…' multirename -After 'Rename' -Provider FileSystem
# Toolbar items have no scope: outside the file system the button flashes "not available here".
Add-PcToolbarItem 'Multi-rename…' multirename -Icon rename -Tooltip 'Rename the selected items with masks' -After 'Unpack'
