# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# DirSync: compare and synchronize folders (shipped plugin, docs/plugins.md "Shipped: DirSync"; issue #27).
#
# "Compare and synchronize folders…" (palette, Shift+F2 in file-system panels) asks for the two folders (the
# active and the other panel's by default), the mode and what to compare, then types Compare-DirSync, which runs the
# bridge's Compare-PcFolder and shows the differences in the list popup. There each item's action is chosen:
#
#   Ctrl+Right   copy to the right (→)        Ctrl+Left   copy to the left (←)
#   Ctrl+K       skip                         Ctrl+Del    mark for deletion (an item on one side only)
#   Ctrl+Z       the suggested action         Ctrl+E      show / hide equal files
#   Ctrl+R       compare again                F9          synchronize…
#
# F9 shows what will happen and types Sync-DirSync (Shift+Enter: as a job, Start-PcJob Sync), which runs
# Sync-PcFolder. Deletions only happen when "Also delete" is checked in that dialog, and go to the Recycle Bin.
#
# The compare's result lives in $global:DirSync (this session); the list's commands are typed, so each change shows
# in the terminal and history like any other command.

if (-not $script:DirSyncFormatLoaded) {
    # As in Processes: a format file of a plugin removed meanwhile is not our error to report.
    Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'DirSync.format.ps1xml') -ErrorAction Ignore
    $script:DirSyncFormatLoaded = $true
}

# ---------------------------------------------------------------- texts

function Get-DirSyncActionText([string]$Action) {
    switch ($Action) {
        'ToRight' { '→' }
        'ToLeft' { '←' }
        'Skip' { 'skip' }
        'DeleteLeft' { '× left' }
        'DeleteRight' { '× right' }
        default { '=' }
    }
}

function Get-DirSyncStatusText([string]$Status) {
    switch ($Status) {
        'LeftOnly' { 'left only' }
        'RightOnly' { 'right only' }
        'LeftNewer' { 'newer left' }
        'RightNewer' { 'newer right' }
        'Differs' { 'differs' }
        'Equal' { 'equal' }
        'Error' { 'error' }
        default { $Status }
    }
}

# The modes as the dialog names them, and as Compare-PcFolder takes them.
function Get-DirSyncModes { [ordered]@{ 'Both ways' = 'TwoWay'; 'Left to right' = 'ToRight'; 'Right to left' = 'ToLeft' } }

# "*.cs;*.txt | bin;obj" (as in Find files): masks before the bar, excluded names after it.
function ConvertFrom-DirSyncMask([string]$Mask) {
    $parts = "$Mask".Split('|', 2)
    $split = { param($s) @("$s".Split(';') | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
    $name = & $split $parts[0]
    [pscustomobject]@{
        Name    = if ($name.Count) { $name } else { @('*') }
        Exclude = if ($parts.Count -gt 1) { & $split $parts[1] } else { @() }
    }
}

# ---------------------------------------------------------------- compare

<#
.SYNOPSIS
Compares two folders with Compare-PcFolder and shows the differences in the list popup (the DirSync tool).
#>
function Compare-DirSync {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][string]$Left,
        [Parameter(Mandatory, Position = 1)][string]$Right,
        [ValidateSet('TwoWay', 'ToRight', 'ToLeft')][string]$Mode = 'TwoWay',
        [switch]$Mirror,
        [string[]]$Name = @('*'),
        [string[]]$Exclude = @(),
        [int]$Depth = -1,
        [switch]$Content,
        [double]$Tolerance = 2,
        [switch]$IgnoreHourShift
    )
    $options = @{
        Left = $Left; Right = $Right; Mode = $Mode; Mirror = [bool]$Mirror; Name = $Name; Exclude = $Exclude
        Depth = $Depth; Content = [bool]$Content; Tolerance = $Tolerance; IgnoreHourShift = [bool]$IgnoreHourShift
    }
    $items = @(Compare-PcFolder @options -IncludeEqual -ErrorAction Stop)
    $global:DirSync = @{
        Left      = (Resolve-Path -LiteralPath $Left).ProviderPath
        Right     = (Resolve-Path -LiteralPath $Right).ProviderPath
        Options   = $options
        Items     = $items
        ShowEqual = [bool]$global:DirSync.ShowEqual
    }
    Show-DirSyncList
}

<#
.SYNOPSIS
Compares the same two folders again, with the same options, and shows the result (Ctrl+R in the list).
#>
function Update-DirSync {
    $s = Get-DirSyncState
    $o = $s.Options
    Compare-DirSync @o
}

function Get-DirSyncState {
    if (-not $global:DirSync) { throw 'Nothing compared yet: use "Compare and synchronize folders…" (Show-DirCompareDialog).' }
    $global:DirSync
}

# Counts of what a sync would do, for titles: "3 →, 1 ←, 2 ×".
function Get-DirSyncPlanText($Items) {
    $n = @{}
    foreach ($i in $Items) { $n[$i.Action] = 1 + [int]$n[$i.Action] }
    $parts = @(
        if ($n.ToRight) { "$($n.ToRight) →" }
        if ($n.ToLeft) { "$($n.ToLeft) ←" }
        if ($n.DeleteLeft + $n.DeleteRight) { "$($n.DeleteLeft + $n.DeleteRight) ×" }
        if ($n.Skip) { "$($n.Skip) skipped" }
    )
    if ($parts) { $parts -join ', ' } else { 'nothing to do' }
}

# A compare item as a row of the result list: display texts, with the item's path ($selPaths in the list's commands)
# and name, size and date for the list itself. The columns come from DefaultDisplayPropertySet, not format data:
# Update-FormatData loads nothing once a format file it loaded before is gone (a plugin removed meanwhile).
function ConvertTo-DirSyncRow {
    param([Parameter(ValueFromPipeline)]$Item)
    begin {
        $columns = [string[]]('Action', 'Status', 'Path', 'Left size', 'Left date', 'Right size', 'Right date', 'Note')
        $size = { param($exists, $length) if (-not $exists) { '' } elseif ($null -eq $length) { '<DIR>' } else { '{0:N0}' -f $length } }
        $date = { param($t) if ($t) { $t.ToString('yyyy-MM-dd HH:mm') } else { '' } }
    }
    process {
        $i = $Item
        $row = [pscustomobject]@{
            Name          = $i.Path
            Action        = Get-DirSyncActionText $i.Action
            Status        = Get-DirSyncStatusText $i.Status
            Path          = if ($i.IsFolder -and $i.LeftExists -ne $i.RightExists) { "$($i.Path)\" } else { $i.Path }
            'Left size'   = & $size $i.LeftExists $i.LeftLength
            'Left date'   = & $date $i.LeftTime
            'Right size'  = & $size $i.RightExists $i.RightLength
            'Right date'  = & $date $i.RightTime
            Note          = $i.Note
            PSPath        = $i.PSPath
            PSIsContainer = $i.IsFolder
            Length        = $i.Length
            LastWriteTime = $i.LastWriteTime
        }
        $set = [System.Management.Automation.PSPropertySet]::new('DefaultDisplayPropertySet', $columns)
        $row.PSObject.Members.Add([System.Management.Automation.PSMemberSet]::new('PSStandardMembers', [System.Management.Automation.PSMemberInfo[]]@($set)))
        $row
    }
}

<#
.SYNOPSIS
Shows the last compare's items in the list popup (in place when it is open), with the DirSync keys.
#>
function Show-DirSyncList {
    $s = Get-DirSyncState
    $shown = @(if ($s.ShowEqual) { $s.Items } else { $s.Items | Where-Object Status -ne 'Equal' })
    $diff = @($s.Items | Where-Object Status -ne 'Equal').Count
    $what = if ($diff -eq 0) { 'no differences' } elseif ($diff -eq 1) { '1 difference' } else { "$diff differences" }
    $title = "$($s.Left)  ⇄  $($s.Right)  ·  $what  ·  $(Get-DirSyncPlanText $s.Items)"
    Show-PcList -InputObject @($shown | ConvertTo-DirSyncRow) -Title $title -Id 'dirsync' -Actions @(
        @{ Key = 'Ctrl+Right'; Title = 'Copy →'; Command = { Set-DirSyncAction ToRight $selPaths } }
        @{ Key = 'Ctrl+Left'; Title = 'Copy ←'; Command = { Set-DirSyncAction ToLeft $selPaths } }
        @{ Key = 'Ctrl+K'; Title = 'Skip'; Command = { Set-DirSyncAction Skip $selPaths } }
        @{ Key = 'Ctrl+Del'; Title = 'Delete'; Command = { Set-DirSyncAction Delete $selPaths } }
        @{ Key = 'Ctrl+Z'; Title = 'Suggested'; Command = { Set-DirSyncAction Suggested $selPaths } }
        @{ Key = 'Ctrl+E'; Title = 'Show equal'; Command = { Switch-DirSyncEqual } }
        @{ Key = 'Ctrl+R'; Title = 'Compare again'; Command = { Update-DirSync } }
        @{ Key = 'F9'; Title = 'Synchronize…'; Command = { Show-DirSyncDialog } }
    )
}

<#
.SYNOPSIS
Shows or hides the equal files in the result list (Ctrl+E).
#>
function Switch-DirSyncEqual {
    $s = Get-DirSyncState
    $s.ShowEqual = -not $s.ShowEqual
    Show-DirSyncList
}

# The compare items of list paths ($selPaths holds each item's left path, or its right one when it has no left).
function Get-DirSyncItem([string[]]$LiteralPath) {
    $s = Get-DirSyncState
    $byPath = @{}
    foreach ($i in $s.Items) {
        $byPath[$i.LeftPath.ToLowerInvariant()] = $i
        $byPath[$i.RightPath.ToLowerInvariant()] = $i
    }
    foreach ($p in $LiteralPath) {
        if ($p -and $byPath.ContainsKey($p.ToLowerInvariant())) { $byPath[$p.ToLowerInvariant()] }
    }
}

<#
.SYNOPSIS
Sets what the sync does with items of the result list: ToRight, ToLeft, Skip, Delete (an item on one side only:
deleted there), or Suggested (what the compare proposed).
#>
function Set-DirSyncAction {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateSet('ToRight', 'ToLeft', 'Skip', 'Delete', 'Suggested')][string]$Action,
        [Parameter(Position = 1)][string[]]$LiteralPath = $selPaths
    )
    $refused = 0
    foreach ($i in Get-DirSyncItem $LiteralPath) {
        $a = switch ($Action) {
            'Suggested' { $i.SuggestedAction }
            'Delete' { if ($i.LeftExists -and -not $i.RightExists) { 'DeleteLeft' } elseif ($i.RightExists -and -not $i.LeftExists) { 'DeleteRight' } }
            'Skip' { if ($i.Status -eq 'Equal') { 'None' } else { 'Skip' } }
            default { $Action }
        }
        if (-not $a -or -not $i.CanDo($a)) { $refused++; continue }
        $i.Action = $a
    }
    if ($refused) {
        $why = switch ($Action) {
            'Delete' { 'only an item on one side can be marked for deletion' }
            default { 'the item it would copy is not on that side' }
        }
        Write-Warning "$refused items left as they were: $why."
    }
    Show-DirSyncList
}

# ---------------------------------------------------------------- sync

# The items a sync works on: copies, and deletions only with $Delete.
function Get-DirSyncPlan($Items, [bool]$Delete) {
    @($Items | Where-Object { $_.Action -in 'ToRight', 'ToLeft' -or ($Delete -and $_.Action -in 'DeleteLeft', 'DeleteRight') })
}

# The sync dialog's rows: what happens to each item.
function Get-DirSyncPreview($Values, $Items) {
    foreach ($i in $Items) {
        $deleting = $i.Action -in 'DeleteLeft', 'DeleteRight'
        $size = if ($i.Action -in 'ToRight', 'DeleteLeft') { $i.LeftLength } else { $i.RightLength }
        [pscustomobject]@{
            Action = if ($deleting -and -not $Values.Delete) { 'kept' } else { Get-DirSyncActionText $i.Action }
            Path   = if ($i.IsFolder) { "$($i.Path)\" } else { $i.Path }
            Size   = if ($null -ne $size) { '{0:N0}' -f $size } else { '' }
        }
    }
}

<#
.SYNOPSIS
Asks before synchronizing the result list (F9): shows what will be copied, and deletes only when asked to.
#>
function Show-DirSyncDialog {
    $s = Get-DirSyncState
    $items = @($s.Items | Where-Object { $_.Action -in 'ToRight', 'ToLeft', 'DeleteLeft', 'DeleteRight' })
    if ($items.Count -eq 0) { throw 'Nothing to synchronize: every item is equal or skipped.' }
    $deletes = @($items | Where-Object { $_.Action -in 'DeleteLeft', 'DeleteRight' }).Count
    $label = if ($deletes) { "Also &delete the $deletes marked items (to the Recycle Bin)" } else { 'Also &delete marked items (none marked)' }
    Show-PcDialog -Title "Synchronize: $(Get-DirSyncPlanText $items)" -OkLabel 'Synchronize' -Job -Items $items -Fields @(
        @{ Name = 'Delete'; Label = $label; Type = 'Bool'; Default = $false }
    ) -Preview {
        param($Values, $Items)
        Get-DirSyncPreview $Values $Items
    } -Command {
        param($Values, $Items, $AsJob)
        'Sync-DirSync' + $(if ($Values.Delete) { ' -Delete' }) + $(if ($AsJob) { ' -AsJob' })
    }
}

<#
.SYNOPSIS
Synchronizes the last compare: copies the items marked → and ←, and with -Delete deletes those marked × (to the
Recycle Bin). In the foreground it compares again afterwards and shows what is left; -AsJob runs it as a job.
#>
function Sync-DirSync {
    [CmdletBinding()]
    param([switch]$Delete, [switch]$AsJob)
    $s = Get-DirSyncState
    $plan = Get-DirSyncPlan $s.Items $Delete
    if ($plan.Count -eq 0) {
        Write-Host 'Nothing to synchronize.'
        return
    }
    if ($AsJob) {
        Start-PcJob Sync -InputObject $plan -Delete:$Delete
        return
    }
    Sync-PcFolder -InputObject $plan -Delete:$Delete
    Update-DirSync
}

# ---------------------------------------------------------------- the compare dialog

<#
.SYNOPSIS
Asks which folders to compare and how (by default the active and the other panel's folders).
#>
function Show-DirCompareDialog {
    param([string]$Left = $source, [string]$Right = $target)
    $o = if ($global:DirSync) { $global:DirSync.Options } else { @{} }
    $mode = ((Get-DirSyncModes).GetEnumerator() | Where-Object Value -eq $o.Mode | Select-Object -First 1).Key
    $mask = (@($o.Name) -join ';') + $(if ($o.Exclude) { ' | ' + (@($o.Exclude) -join ';') })
    Show-PcDialog -Title 'Compare and synchronize folders' -OkLabel 'Compare' -Fields @(
        @{ Name = 'Left'; Label = '&Left'; Type = 'Path'; Folder = $true; Default = $Left }
        @{ Name = 'Right'; Label = '&Right'; Type = 'Path'; Folder = $true; Default = $Right }
        @{ Name = 'Mode'; Label = '&Mode'; Type = 'Choice'; Options = @((Get-DirSyncModes).Keys); Default = $(if ($mode) { $mode } else { 'Both ways' }) }
        @{ Name = 'Mirror'; Label = 'One way: m&irror (delete what the source does not have; overwrite newer targets)'; Type = 'Bool'; Default = [bool]$o.Mirror }
        @{ Name = 'Subfolders'; Label = '&Subfolders'; Type = 'Bool'; Default = $o.Depth -ne 0 }
        @{ Name = 'Mask'; Label = '&Files (*.cs;*.txt | bin;obj excludes)'; Default = $(if ($mask -and $mask -ne '*') { $mask } else { '*' }) }
        @{ Name = 'Content'; Label = 'Compare &content of files of the same size'; Type = 'Bool'; Default = [bool]$o.Content }
        @{ Name = 'Tolerance'; Label = '&Time tolerance (seconds)'; Type = 'Number'; Min = 0; Max = 86400; Default = $(if ($null -ne $o.Tolerance) { $o.Tolerance } else { 2 }) }
        @{ Name = 'IgnoreHourShift'; Label = 'Ignore a time difference of exactly one &hour (daylight saving on FAT)'; Type = 'Bool'; Default = [bool]$o.IgnoreHourShift }
    ) -Command {
        param($Values)
        Get-DirCompareCommand $Values
    }
}

# The command the compare dialog types.
function Get-DirCompareCommand($Values) {
    $q = { param($s) [PwshCommander.Bridge.Engine]::Quote([string]$s) }
    if (-not $Values.Left -or -not $Values.Right) { throw 'Choose both folders.' }
    $m = ConvertFrom-DirSyncMask $Values.Mask
    $mode = (Get-DirSyncModes)[[string]$Values.Mode]
    if (-not $mode) { $mode = 'TwoWay' }
    $cmd = "Compare-DirSync $(& $q $Values.Left) $(& $q $Values.Right) -Mode $mode"
    if ($Values.Mirror -and $mode -ne 'TwoWay') { $cmd += ' -Mirror' }
    if (-not $Values.Subfolders) { $cmd += ' -Depth 0' }
    if (($m.Name -join ';') -ne '*') { $cmd += ' -Name ' + (($m.Name | ForEach-Object { & $q $_ }) -join ', ') }
    if ($m.Exclude.Count) { $cmd += ' -Exclude ' + (($m.Exclude | ForEach-Object { & $q $_ }) -join ', ') }
    if ($Values.Content) { $cmd += ' -Content' }
    $tol = [double]$Values.Tolerance
    if ($tol -ne 2) { $cmd += ' -Tolerance ' + $tol.ToString([cultureinfo]::InvariantCulture) }
    if ($Values.IgnoreHourShift) { $cmd += ' -IgnoreHourShift' }
    $cmd
}

# ---------------------------------------------------------------- command, key

Add-PcCommand dirsync-compare { Show-DirCompareDialog } -Title 'Compare and synchronize folders…' -Silent
Set-PcKey Shift+F2 dirsync-compare -Provider FileSystem
Add-PcToolbarItem 'Compare folders' dirsync-compare -Icon compare -Tooltip 'Compare and synchronize folders' -After 'Swap'
