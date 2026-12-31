# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Ports: the Ports: drive (shipped plugin, docs/plugins.md "Shipped: Ports").
#
# Ports:\ lists the TCP listeners, one item per port and process, named "<port> <process> (<pid>)":
# Ports:\3000 node (5150). Ports:\Connections has the TCP connections ("<local port>-<remote port> <process> (<pid>)"),
# Ports:\UDP the UDP sockets. Names start with the port, so they sort by it, and hold no address: a dot in a name
# would put the rest of it into the Ext column.
#
#   columns       Address (where it listens, or the other end of a connection), State, Service
#   format view   port, protocol, addresses, state, process, PID, service, user, path
#   F3            the same as a list, with the process's command line
#   F8 / Del      Kill process…        Alt+Enter   Go to process (Proc:\All in the other panel)
#
# Listings re-run every 2 s. The data comes from the bridge's Get-PcPort, which writes one object per socket.

if (-not $script:PortsFormatLoaded) {
    # As in Processes: a format file of a plugin removed meanwhile is not our error to report.
    Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Ports.format.ps1xml') -ErrorAction Ignore
    $script:PortsFormatLoaded = $true
}

# ---------------------------------------------------------------- the drive

# Addresses for people: every address is "all", the computer itself "localhost"; each once.
function Format-PortAddress([string[]]$Address) {
    $names = foreach ($a in $Address) {
        if ($a -in '0.0.0.0', '::') { 'all' }
        elseif ($a -eq '::1' -or $a -like '127.*') { 'localhost' }
        else { $a }
    }
    @($names | Select-Object -Unique) -join ', '
}

# An address with its port, as it is written in a URL: 10.0.0.5:443, [fe80::1]:443.
function Format-PortEndpoint([string]$Address, [int]$Port) {
    if ($Address.Contains(':')) { "[$Address]:$Port" } else { "${Address}:$Port" }
}

# The sockets of one item (same ports and process) as the panels show them.
function ConvertTo-PortItem([string]$Name, [object[]]$Socket) {
    $first = $Socket[0]
    $connection = $first.RemoteAddress -ne ''
    $local = Format-PortAddress $Socket.LocalAddress
    [pscustomobject]@{
        PSTypeName   = 'Ports.Item'
        Name         = $Name
        IsContainer  = $false
        Protocol     = "$($first.Protocol)".ToUpperInvariant()
        Port         = $first.LocalPort
        RemotePort   = if ($connection) { $first.RemotePort }
        Address      = if ($connection) { Format-PortAddress $Socket.RemoteAddress } else { $local }
        Local        = @($Socket | ForEach-Object { Format-PortEndpoint $_.LocalAddress $_.LocalPort } | Select-Object -Unique)
        Remote       = @(if ($connection) { $Socket | ForEach-Object { Format-PortEndpoint $_.RemoteAddress $_.RemotePort } | Select-Object -Unique })
        State        = @($Socket.State | Where-Object { $null -ne $_ } | Select-Object -Unique) -join ', '
        # Open to more than this computer (whether the firewall lets anyone in is another matter).
        Exposed      = -not $connection -and $local -ne 'localhost'
        ProcessId    = $first.ProcessId
        ProcessName  = $first.ProcessName
        Path         = $first.Path
        User         = $first.User
        Services     = $first.Services
        CommandLine  = $null
    }
}

# The items of a folder: '' (TCP listeners), Connections or UDP; only those of a port or process when given.
function Get-PortItem([string]$Folder, [int[]]$Port = @(), [int[]]$ProcessId = @()) {
    $protocol = if ($Folder -eq 'UDP') { 'Udp' } else { 'Tcp' }
    $groups = [ordered]@{}
    foreach ($s in Get-PcPort -Port $Port -ProcessId $ProcessId -Protocol $protocol) {
        if ($protocol -eq 'Tcp') {
            if (($s.State -eq 'Listen') -ne ($Folder -eq '')) { continue }
            # A closed connection Windows still remembers belongs to no process any more.
            if ($s.ProcessId -eq 0) { continue }
        }
        $ports = if ($Folder -eq 'Connections') { "$($s.LocalPort)-$($s.RemotePort)" } else { "$($s.LocalPort)" }
        # No name: the process has exited, but one it started still holds the socket.
        $process = if ($s.ProcessName) { $s.ProcessName } else { 'unknown' }
        $name = "$ports $process ($($s.ProcessId))"
        if (-not $groups.Contains($name)) { $groups[$name] = [System.Collections.Generic.List[object]]::new() }
        $groups[$name].Add($s)
    }
    foreach ($name in $groups.Keys) { ConvertTo-PortItem $name $groups[$name] }
}

# The item a drive path names, while its socket is open and its process still has that name. Accepts a path
# relative to the drive (as the drive's scriptblocks get it) or a full one (Ports:\…).
function Resolve-PortPath([string]$Path) {
    $p = ($Path -replace '^Ports:', '').Trim('\')
    if ($p -notmatch '^(?:(Connections|UDP)\\)?(\d{1,5})(?:-\d{1,5})? .* \((\d{1,9})\)$') { return }
    $folder, $port, $id = "$($Matches[1])", [int]$Matches[2], [int]$Matches[3]
    if ($port -gt 65535) { return }
    $name = $p.Split('\')[-1]
    Get-PortItem $folder -Port $port -ProcessId $id | Where-Object Name -eq $name
}

function Get-PortFolder([string]$Name) {
    # No ProcessId: the commands pass over it.
    [pscustomobject]@{ PSTypeName = 'Ports.Item'; Name = $Name; IsContainer = $true }
}

# No -Remove: Remove-Item on a port would read as closing it, and it can only end the whole process.
Register-PcDrive Ports -Description 'Network ports' -Icon globe -Refresh 2s -List {
    param($Path)
    if (-not $Path) {
        Get-PortFolder Connections
        Get-PortFolder UDP
    }
    elseif ($Path -notin 'Connections', 'UDP') { return }
    Get-PortItem $Path
} -Item {
    param($Path)
    if ($Path -eq 'Connections') { return Get-PortFolder Connections }
    if ($Path -eq 'UDP') { return Get-PortFolder UDP }
    $item = Resolve-PortPath $Path
    if ($item) {
        $item.CommandLine = (Get-PcProcess -Id $item.ProcessId -Detail -ErrorAction Ignore).CommandLine
        $item
    }
}

# ---------------------------------------------------------------- the kill dialog

# The processes of items, each once, as their first item.
function Get-PortOwner($Items) {
    $Items | Where-Object ProcessId | Group-Object ProcessId | ForEach-Object { $_.Group[0] }
}

# The dialog's rows: each process, and below it every port it loses.
function Get-PortKillPlan($Values, $Items) {
    foreach ($o in Get-PortOwner $Items) {
        $note, $state = '', $null
        if ($o.ProcessId -eq 4) { $note, $state = 'part of Windows: it is not killed', 'muted' }
        elseif ($o.Services) { $note, $state = "hosts the service $($o.Services -join ', '): better stopped in Svc:", 'warning' }
        [pscustomobject]@{ Name = $o.ProcessName; PID = $o.ProcessId; Address = ''; State = ''; Note = $note; PcState = $state }
        if ($o.ProcessId -eq 4) { continue }
        foreach ($folder in @('', 'UDP') + @(if ($Values.Connections) { 'Connections' })) {
            foreach ($i in Get-PortItem $folder -ProcessId $o.ProcessId) {
                $ports = if ($i.RemotePort) { "$($i.Port)-$($i.RemotePort)" } else { "$($i.Port)" }
                [pscustomobject]@{ Name = "  $($i.Protocol) $ports"; PID = ''; Address = $i.Address; State = $i.State; Note = '' }
            }
        }
    }
}

# The command the kill dialog types.
function Get-PortKillCommand($Items) {
    $ids = @(Get-PortOwner $Items | Where-Object ProcessId -ne 4 | ForEach-Object { [int]$_.ProcessId })
    if ($ids.Count -eq 0) { throw 'No process to kill.' }
    "Stop-Process -Id $($ids -join ', ') -Force"
}

<#
.SYNOPSIS
Asks before killing the processes that own the ports of Ports:\ paths (the selection: $selPaths).
#>
function Show-PortKillDialog {
    param([Parameter(Position = 0)][string[]]$LiteralPath = $selPaths)
    $items = @($LiteralPath | Where-Object { $_ } | ForEach-Object { Resolve-PortPath $_ })
    $owners = @(Get-PortOwner $items)
    if ($owners.Count -eq 0) { throw 'No open port selected.' }
    if (-not @($owners | Where-Object ProcessId -ne 4)) {
        throw 'System (4) is Windows itself and cannot be killed: its ports belong to drivers, such as file sharing (445) and the web server HTTP.sys.'
    }
    $title = if ($owners.Count -eq 1) { "Kill $($owners[0].ProcessName) ($($owners[0].ProcessId))" } else { "Kill $($owners.Count) processes" }
    Show-PcDialog -Title $title -OkLabel 'Kill' -Items $items -Fields @(
        @{ Name = 'Connections'; Label = 'Show &connections too'; Type = 'Bool'; Default = $true }
    ) -Preview {
        param($Values, $Items)
        Get-PortKillPlan $Values $Items
    } -Command {
        param($Values, $Items)
        Get-PortKillCommand $Items
    }
}

<#
.SYNOPSIS
Shows the process that owns a port in the other panel, selected in Proc:\All.
#>
function Show-PortProcess {
    param([Parameter(Position = 0)][string[]]$LiteralPath = $selPaths)
    $item = @($LiteralPath | Where-Object { $_ } | ForEach-Object { Resolve-PortPath $_ })[0]
    if (-not $item) { throw 'No open port selected.' }
    if ((Get-PSDrive Proc -ErrorAction Ignore).Provider.Name -ne 'PcScript') { throw 'The drive Proc: is not there: turn on the plugin Processes in the settings.' }
    if (-not $item.ProcessName) { throw "The process $($item.ProcessId) has exited; one it started still holds the port." }
    Select-PcItem -Other -InputObject "Proc:\All\$($item.ProcessName) ($($item.ProcessId))"
}

# ---------------------------------------------------------------- columns, colours, commands, keys, menu, hotlist

$portScope = @{ Provider = 'PcScript'; Path = 'Ports:\' }

Register-PcColumn -Name Address @portScope -Width 24 -Value { param($Item) $Item.Address }
Register-PcColumn -Name State @portScope -Width 12 -Value { param($Item) $Item.State }
Register-PcColumn -Name Service @portScope -Width 20 -Value { param($Item) $Item.Services -join ', ' }

# Colours: open to more than this computer orange, other users' processes dim.
Register-PcColor Ports @portScope -Item {
    param($Item)
    if (-not $Item.ProcessId) { return }
    $st = @{}
    if ($Item.Exposed) { $st.Color = 'orange' }
    if ($Item.User -ne "$env:USERDOMAIN\$env:USERNAME") { $st.Dim = $true }
    if ($st.Count) { $st }
}

Add-PcCommand port-kill { Show-PortKillDialog $selPaths } -Title 'Kill the process of a port…' -Silent @portScope
Add-PcCommand port-process { Show-PortProcess $selPaths } -Title 'Go to the process of a port (other panel)' @portScope

Set-PcKey F8 port-kill -Title 'Kill' @portScope
Set-PcKey Del port-kill @portScope
Set-PcKey Alt+Enter port-process @portScope

Add-PcMenuItem 'Kill process…' port-kill -Before 'Open' @portScope
Add-PcMenuItem 'Go to process' port-process -Before 'Open' @portScope
Add-PcMenuItem -Separator -Before 'Open' @portScope

Add-PcHotlistItem 'Network ports' 'Ports:\' -Icon globe
