# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Processes: the Proc: drive (shipped plugin, docs/plugins.md "Shipped: Processes").
#
# Proc:\ lists the processes as a tree by parent: a process with children is a folder. Items are named
# "<name> (<pid>)", so Proc:\explorer (4242)\cmd (5150) is cmd under explorer. A path is resolved by the pid in its
# last part (its name must still match), so a panel inside a process keeps working when an ancestor exits.
#
#   Size column   working set (memory)          Date column   start time
#   columns       CPU %, User, Path             format view   PID, CPU, memory, private bytes, threads, user, path
#   F8 / Del      Kill…  (Shift: with the child processes)    Alt+Enter   the executable's Windows properties
#   F3            the process's properties (command line included)
#   menu          Kill…, Kill process tree…, Priority…, Open file location, File properties
#
# Listings re-run every 2 s. Every action is a command typed in the terminal (Stop-Process, Stop-ProcessTree,
# Set-ProcessPriority…); when Windows denies one, the app offers "Retry as administrator".
#
# The data comes from the bridge's Get-PcProcess (one native snapshot, shared by every runspace of this pwsh).

if (-not $script:ProcFormatLoaded) {
    # Update-FormatData reads again every format file the session loaded so far, and loads nothing when one of them
    # is gone (a plugin removed meanwhile): not our error to report. Without the views the items still list, and the
    # listing runspaces, new after every plugin change, load them cleanly (the panel's format view and F3 run there).
    Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Processes.format.ps1xml') -ErrorAction Ignore
    $script:ProcFormatLoaded = $true
}

# ---------------------------------------------------------------- the drive

# One process as the panels show it. -Flat: never a folder (Proc:\All).
function ConvertTo-ProcessItem($Process, [switch]$Flat) {
    [pscustomobject]@{
        PSTypeName    = 'Processes.Item'
        Name          = "$($Process.Name) ($($Process.Id))"
        IsContainer   = -not $Flat -and $Process.ChildCount -gt 0
        Length        = $Process.WorkingSet
        LastWriteTime = $Process.StartTime
        Id            = $Process.Id
        ParentId      = $Process.ParentId
        ProcessName   = $Process.Name
        Cpu           = $Process.Cpu
        CpuTime       = $Process.CpuTime
        WorkingSet    = $Process.WorkingSet
        PrivateBytes  = $Process.PrivateBytes
        Threads       = $Process.Threads
        Handles       = $Process.Handles
        Priority      = $Process.Priority
        User          = $Process.User
        SessionId     = $Process.SessionId
        StartTime     = $Process.StartTime
        Path          = $Process.Path
        CommandLine   = $Process.CommandLine
    }
}

# The process a drive path names: the pid in its last part, if that process still has the name the part shows.
# Accepts a path relative to the drive (as the drive's scriptblocks get it) or a full one (Proc:\…).
function Resolve-ProcessPath([string]$Path, [switch]$Detail) {
    $leaf = ($Path -replace '^Proc:', '').TrimEnd('\').Split('\')[-1]
    if ($leaf -notmatch '^(.*) \((\d+)\)$') { throw "$Path is not a process: its name ends with (<process id>)." }
    $name, $id = $Matches[1], [int]$Matches[2]
    $p = Get-PcProcess -Id $id -Detail:$Detail -ErrorAction Ignore
    if ($p -and $p.Name -eq $name) { $p }
}

# Proc:\All: every process in one flat list (sort by size for memory, Ctrl+S to filter by name). Its name has no
# "(<pid>)", so no process is mistaken for it, and its items resolve by their last part like any other.
function Get-ProcessAllItem {
    # No Id: Get-ProcessItem (kill, priority, file) passes over it.
    [pscustomobject]@{ PSTypeName = 'Processes.Item'; Name = 'All'; IsContainer = $true; ProcessName = 'All processes' }
}

Register-PcDrive Proc -Description 'Processes' -Icon process -Refresh 2s -List {
    param($Path)
    if (-not $Path) {
        Get-ProcessAllItem
        $children = Get-PcProcess -ChildOf 0
    }
    elseif ($Path -eq 'All') {
        foreach ($c in Get-PcProcess) { ConvertTo-ProcessItem $c -Flat }
        return
    }
    else {
        # A process that exited is no item any more (-Item), so its listing fails as "does not exist" before this
        # runs, and the panel goes up; this covers one that exits in between.
        $p = Resolve-ProcessPath $Path
        if (-not $p) { return }
        $children = Get-PcProcess -ChildOf $p.Id
    }
    foreach ($c in $children) { ConvertTo-ProcessItem $c }
} -Item {
    param($Path)
    if ($Path -eq 'All') { return Get-ProcessAllItem }
    # Under All, a process is no folder (Enter does nothing there).
    if ($p = Resolve-ProcessPath $Path -Detail) { ConvertTo-ProcessItem $p -Flat:($Path -like 'All\*') }
} -Remove {
    param($Path)
    if ($Path -eq 'All') { throw 'Proc:\All lists every process; it cannot be removed.' }
    # Remove-Item kills that process only (its children go on, as with Task Manager's End task).
    $p = Resolve-ProcessPath $Path
    if (-not $p) { throw "$Path has exited." }
    Stop-Process -Id $p.Id -Force -ErrorAction Stop
}

# ---------------------------------------------------------------- functions the commands type

# The processes of drive paths (Proc:\…), as their items.
function Get-ProcessItem([string[]]$LiteralPath) {
    foreach ($p in $LiteralPath) {
        if (-not $p) { continue }
        $item = Get-Item -LiteralPath $p -ErrorAction SilentlyContinue
        if ($item -and $item.PSObject.Properties['Id']) { $item }
    }
}

# Process ids in the order to stop them: each one's descendants first (deepest first), every id once.
function Get-ProcessTreeOrder([int[]]$Id) {
    $all = @(Get-PcProcess)
    $children = @{}
    foreach ($p in $all) {
        if ($p.ParentId) {
            if (-not $children.ContainsKey($p.ParentId)) { $children[$p.ParentId] = [System.Collections.Generic.List[object]]::new() }
            $children[$p.ParentId].Add($p)
        }
    }
    $byId = @{}
    foreach ($p in $all) { $byId[$p.Id] = $p }
    $seen = [System.Collections.Generic.HashSet[int]]::new()
    $order = [System.Collections.Generic.List[object]]::new()
    function Visit($p, $depth) {
        if (-not $seen.Add($p.Id)) { return }
        if ($children.ContainsKey($p.Id)) { foreach ($c in $children[$p.Id]) { Visit $c ($depth + 1) } }
        $order.Add([pscustomobject]@{ Process = $p; Depth = $depth })
    }
    foreach ($i in $Id) { if ($byId.ContainsKey($i)) { Visit $byId[$i] 0 } }
    $order
}

<#
.SYNOPSIS
Stops processes and all their child processes, children first.
#>
function Stop-ProcessTree {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory, Position = 0, ValueFromPipelineByPropertyName)][int[]]$Id)
    begin { $ids = [System.Collections.Generic.List[int]]::new() }
    process { $ids.AddRange($Id) }
    end {
        foreach ($o in Get-ProcessTreeOrder $ids) {
            $p = $o.Process
            if (-not $PSCmdlet.ShouldProcess("$($p.Name) ($($p.Id))", 'Stop-Process')) { continue }
            # One that ended meanwhile (with its parent, say) is no error.
            if (-not (Get-Process -Id $p.Id -ErrorAction Ignore)) { continue }
            try { Stop-Process -Id $p.Id -Force -ErrorAction Stop }
            catch { $PSCmdlet.WriteError($_) }
        }
    }
}

<#
.SYNOPSIS
Sets the priority class of processes.
#>
function Set-ProcessPriority {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipelineByPropertyName)][int[]]$Id,
        [Parameter(Mandatory, Position = 1)][System.Diagnostics.ProcessPriorityClass]$Priority
    )
    process {
        foreach ($i in $Id) {
            try {
                $p = Get-Process -Id $i -ErrorAction Stop
                if ($PSCmdlet.ShouldProcess("$($p.ProcessName) ($i)", "Priority $Priority")) { $p.PriorityClass = $Priority }
            } catch { $PSCmdlet.WriteError($_) }
        }
    }
}

<#
.SYNOPSIS
The executable files of processes, given as Proc:\ paths or as process ids.
#>
function Get-ProcessFile {
    param([Parameter(Position = 0)][string[]]$LiteralPath, [int[]]$Id)
    $files = @(
        foreach ($item in Get-ProcessItem $LiteralPath) {
            if ($item.Path) { $item.Path } else { Write-Warning "$($item.Name): Windows does not give its file (run as administrator for other users' and protected processes)." }
        }
        foreach ($p in $(if ($Id) { Get-PcProcess -Id $Id })) {
            if ($p.Path) { $p.Path } else { Write-Warning "$($p.Name) ($($p.Id)): Windows does not give its file." }
        }
    )
    $files | Select-Object -Unique
}

<#
.SYNOPSIS
Shows the executable of a process in the other panel, selected.
#>
function Show-ProcessFile {
    param([Parameter(Position = 0)][string[]]$LiteralPath, [int[]]$Id)
    $file = @(Get-ProcessFile -LiteralPath $LiteralPath -Id $Id)[0]
    if ($file) { Select-PcItem -Other -InputObject $file }
}

# ---------------------------------------------------------------- dialogs

# The kill dialog's rows: the chosen processes, with their descendants (indented) when Tree is on.
function Get-ProcessKillPlan($Values, $Items) {
    $ids = @($Items | ForEach-Object { [int]$_.Id })
    if ($Values.Tree) {
        $order = @(Get-ProcessTreeOrder $ids)
        # Shown parents first: the reverse of the order they are stopped in.
        [array]::Reverse($order)
        foreach ($o in $order) {
            [pscustomobject]@{ Name = ('  ' * $o.Depth) + $o.Process.Name; PID = $o.Process.Id; User = $o.Process.User; Path = $o.Process.Path }
        }
    } else {
        foreach ($i in $Items) { [pscustomobject]@{ Name = $i.ProcessName; PID = $i.Id; User = $i.User; Path = $i.Path } }
    }
}

# The command the kill dialog types.
function Get-ProcessKillCommand($Values, $Items) {
    $ids = @($Items | ForEach-Object { [int]$_.Id } | Select-Object -Unique)
    if ($ids.Count -eq 0) { throw 'No process to kill.' }
    if ($Values.Tree) { "Stop-ProcessTree -Id $($ids -join ', ')" } else { "Stop-Process -Id $($ids -join ', ') -Force" }
}

<#
.SYNOPSIS
Asks before killing the processes of Proc:\ paths (the selection: $selPaths).
#>
function Show-ProcessKillDialog {
    param([Parameter(Position = 0)][string[]]$LiteralPath = $selPaths, [switch]$Tree)
    $items = @(Get-ProcessItem $LiteralPath)
    if ($items.Count -eq 0) { throw 'No process selected.' }
    $title = if ($items.Count -eq 1) { "Kill $($items[0].Name)" } else { "Kill $($items.Count) processes" }
    Show-PcDialog -Title $title -OkLabel 'Kill' -Items $items -Fields @(
        @{ Name = 'Tree'; Label = 'Also kill their &child processes'; Type = 'Bool'; Default = [bool]$Tree }
    ) -Preview {
        param($Values, $Items)
        Get-ProcessKillPlan $Values $Items
    } -Command {
        param($Values, $Items)
        Get-ProcessKillCommand $Values $Items
    }
}

<#
.SYNOPSIS
Asks for the priority of the processes of Proc:\ paths (the selection: $selPaths).
#>
function Show-ProcessPriorityDialog {
    param([Parameter(Position = 0)][string[]]$LiteralPath = $selPaths)
    $items = @(Get-ProcessItem $LiteralPath)
    if ($items.Count -eq 0) { throw 'No process selected.' }
    $title = if ($items.Count -eq 1) { "Priority of $($items[0].Name)" } else { "Priority of $($items.Count) processes" }
    $current = if ($items[0].Priority) { "$($items[0].Priority)" } else { 'Normal' }
    Show-PcDialog -Title $title -OkLabel 'Set' -Items $items -Fields @(
        @{ Name = 'Priority'; Label = '&Priority (RealTime can stall the system; it needs administrator rights)'; Type = 'Choice'
           Options = 'Idle', 'BelowNormal', 'Normal', 'AboveNormal', 'High', 'RealTime'; Default = $current }
    ) -Command {
        param($Values, $Items)
        $ids = @($Items | ForEach-Object { [int]$_.Id } | Select-Object -Unique)
        if ($ids.Count -eq 0) { throw 'No process selected.' }
        # Priority is one of the fixed options: no quoting needed beyond the literal.
        "Set-ProcessPriority -Id $($ids -join ', ') -Priority $([PwshCommander.Bridge.Engine]::Quote($Values.Priority))"
    }
}

# ---------------------------------------------------------------- columns, commands, keys, menu, hotlist

$procScope = @{ Provider = 'PcScript'; Path = 'Proc:\' }

Register-PcColumn -Name 'CPU %' @procScope -Width 6 -Align Right -Value {
    param($Item)
    if ($Item.Cpu -ge 0.05) { '{0:0.0}' -f $Item.Cpu }
}
Register-PcColumn -Name User @procScope -Width 14 -Value {
    param($Item)
    # The account without its domain (NT AUTHORITY\SYSTEM → SYSTEM); the format view has it whole.
    "$($Item.User)".Split('\')[-1]
}
Register-PcColumn -Name Path @procScope -Width 40 -Value { param($Item) $Item.Path }

# Colours (API 1.7): busy processes stand out, other users' processes step back. CPU % is of all cores, so 25 %
# is a whole core on a 4-core machine.
Register-PcColor Processes @procScope -Item {
    param($Item)
    if ($null -eq $Item.Id) { return }
    $st = @{}
    if ($Item.Cpu -ge 25) { $st.Color = 'red'; $st.Bold = $true }
    elseif ($Item.Cpu -ge 5) { $st.Color = 'orange' }
    if ($Item.User -and $Item.User -ne "$env:USERDOMAIN\$env:USERNAME") { $st.Dim = $true }
    if ($st.Count) { $st }
}

Add-PcCommand proc-kill { Show-ProcessKillDialog $selPaths } -Title 'Kill process…' -Silent @procScope
Add-PcCommand proc-kill-tree { Show-ProcessKillDialog $selPaths -Tree } -Title 'Kill process tree…' -Silent @procScope
Add-PcCommand proc-priority { Show-ProcessPriorityDialog $selPaths } -Title 'Process priority…' -Silent @procScope
Add-PcCommand proc-location { Show-ProcessFile $selPaths } -Title 'Open file location (other panel)' @procScope
Add-PcCommand proc-properties { Show-PcProperties -LiteralPath (Get-ProcessFile $selPaths) } -Title 'File properties of the executable' @procScope

Set-PcKey F8 proc-kill -Title 'Kill' @procScope
Set-PcKey Del proc-kill @procScope
Set-PcKey Shift+F8 proc-kill-tree @procScope
Set-PcKey Shift+Del proc-kill-tree @procScope
Set-PcKey Alt+Enter proc-properties @procScope

Add-PcMenuItem 'Kill…' proc-kill -Before 'Open' @procScope
Add-PcMenuItem 'Kill process tree…' proc-kill-tree -Before 'Open' @procScope
Add-PcMenuItem 'Priority…' proc-priority -Before 'Open' @procScope
Add-PcMenuItem 'Open file location' proc-location -Before 'Open' @procScope
Add-PcMenuItem 'File properties' proc-properties -Before 'Open' @procScope
Add-PcMenuItem -Separator -Before 'Open' @procScope

Add-PcHotlistItem 'Processes' 'Proc:\' -Icon process
