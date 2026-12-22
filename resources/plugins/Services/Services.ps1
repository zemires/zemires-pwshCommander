# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Services: the Svc: drive (shipped plugin, docs/plugins.md "Shipped: Services").
#
# Svc:\ lists the Windows services, one item per service, named by its service name (Svc:\Spooler).
#
#   columns       Display name, Status (with the startup type: "Running · Auto"), Account
#   format view   name, display name, status, startup type, account, process id
#   F3            the service's properties (description, binary, dependencies)
#   F8 / Del      Stop…        Shift+F8   Restart…        Alt+Enter   Startup type…
#   menu          Start, Stop…, Restart…, Startup type…
#
# Listings re-run every 3 s. Every action is a command typed in the terminal (Start-Service, Stop-Service,
# Restart-Service, Set-Service). Changing a service needs administrator rights, so in a session that is not elevated
# the command is typed inside Invoke-PcAdmin { … } (one UAC prompt per session).
#
# The data comes from the bridge's Get-PcService (one native snapshot, shared by every runspace of this pwsh).

if (-not $script:SvcFormatLoaded) {
    # As in Processes: a format file of a plugin removed meanwhile is not our error to report.
    Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Services.format.ps1xml') -ErrorAction Ignore
    $script:SvcFormatLoaded = $true
}

# ---------------------------------------------------------------- the drive

# One service as the panels show it.
function ConvertTo-ServiceItem($Service) {
    [pscustomobject]@{
        PSTypeName          = 'Services.Item'
        Name                = $Service.Name
        IsContainer         = $false
        DisplayName         = $Service.DisplayName
        Status              = $Service.Status
        StartType           = $Service.StartType
        UserName            = $Service.UserName
        ProcessId           = $Service.ProcessId
        ServiceType         = $Service.ServiceType
        CanStop             = $Service.CanStop
        BinaryPathName      = $Service.BinaryPathName
        RequiredServices    = $Service.RequiredServices
        DependentServices   = $Service.DependentServices
        Description         = $Service.Description
    }
}

Register-PcDrive Svc -Description 'Services' -Icon settings -Refresh 3s -List {
    param($Path)
    # No folders: only the root has items.
    if ($Path) { return }
    foreach ($s in Get-PcService) { ConvertTo-ServiceItem $s }
} -Item {
    param($Path)
    if (-not $Path -or $Path.Contains('\')) { return }
    $s = Get-PcService -Name ([WildcardPattern]::Escape($Path)) -Detail -ErrorAction Ignore
    if ($s) { ConvertTo-ServiceItem $s }
}

# ---------------------------------------------------------------- functions the commands type

<#
.SYNOPSIS
The service names of Svc:\ paths (Svc:\Spooler → Spooler).
#>
function Get-ServiceName {
    param([Parameter(Position = 0)][string[]]$LiteralPath)
    foreach ($p in $LiteralPath) {
        if (-not $p) { continue }
        $name = ($p -replace '^Svc:', '').Trim('\')
        if ($name -and -not $name.Contains('\')) { $name }
    }
}

# The Status column: the state and the startup type, short ("Running · Auto", "Stopped · Disabled", "Start… · Manual").
function Format-ServiceState($Item) {
    $status = "$($Item.Status)" -replace 'Pending$', '…'
    $start = switch ("$($Item.StartType)") {
        'Automatic' { 'Auto' }
        'AutomaticDelayedStart' { 'Delayed' }
        default { $_ }
    }
    if ($start) { "$status · $start" } else { $status }
}

# Whether this session may change services itself (else commands go through Invoke-PcAdmin).
function Test-ServiceElevated {
    ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
}

# A command that changes services, as it is typed: inside Invoke-PcAdmin { … } unless the session is elevated.
function Format-ServiceCommand([string]$Command) {
    if (Test-ServiceElevated) { $Command } else { "Invoke-PcAdmin { $Command }" }
}

# '-Name 'a', 'b'' for service names, each quoted.
function Format-ServiceNames([string[]]$Name) {
    '-Name ' + (($Name | ForEach-Object { [PwshCommander.Bridge.Engine]::Quote($_) }) -join ', ')
}

# The running services that depend on these, directly or not: each once, with its depth (1 = direct), parents first.
function Get-ServiceRunningDependents([string[]]$Name) {
    $byName = @{}
    foreach ($s in Get-PcService) { $byName[$s.Name] = $s }
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($n in $Name) { $null = $seen.Add($n) }
    $out = [System.Collections.Generic.List[object]]::new()
    function Visit($svc, $depth) {
        foreach ($d in $svc.DependentServices) {
            $dep = $byName[$d]
            if (-not $dep -or $dep.Status -eq 'Stopped' -or -not $seen.Add($dep.Name)) { continue }
            $out.Add([pscustomobject]@{ Service = $dep; Depth = $depth })
            Visit $dep ($depth + 1)
        }
    }
    foreach ($n in $Name) { if ($byName[$n]) { Visit $byName[$n] 1 } }
    $out
}

# ---------------------------------------------------------------- dialogs

# The stop (or restart) dialog's rows: the chosen services and their running dependents, with what happens to each.
function Get-ServiceStopPlan($Values, $Items, [switch]$Restart) {
    foreach ($i in $Items) {
        $note, $state = '', $null
        if ($i.Status -eq 'Stopped') {
            if ($Restart) { $note = 'not running: it is started' } else { $note, $state = 'already stopped', 'muted' }
        }
        elseif (-not $i.CanStop) { $note, $state = 'does not accept a stop now', 'warning' }
        [pscustomobject]@{ Name = $i.Name; 'Display name' = $i.DisplayName; Status = "$($i.Status)"; Note = $note; PcState = $state }
    }
    foreach ($d in Get-ServiceRunningDependents @($Items.Name)) {
        $note, $state = if (-not $Values.Dependents) { 'depends on it: the stop fails', 'error' }
                        elseif ($Restart) { 'stopped, then started again', 'changed' }
                        else { 'depends on it: stopped too', 'changed' }
        [pscustomobject]@{
            Name = ('  ' * $d.Depth) + $d.Service.Name; 'Display name' = $d.Service.DisplayName; Status = "$($d.Service.Status)"
            Note = $note; PcState = $state
        }
    }
}

# The command the stop (or restart) dialog types.
function Get-ServiceStopCommand($Values, $Items, [switch]$Restart) {
    $names = @($Items | ForEach-Object { $_.Name } | Select-Object -Unique)
    if ($names.Count -eq 0) { throw 'No service selected.' }
    $force = if ($Values.Dependents) { ' -Force' } else { '' }
    $cmd = if ($Restart) { "Restart-Service $(Format-ServiceNames $names)$force" } else { "Stop-Service $(Format-ServiceNames $names)$force" }
    if ($Restart -and $Values.Dependents) {
        # Restart-Service -Force stops the dependents but does not start them again: these were running.
        $deps = @(Get-ServiceRunningDependents $names | ForEach-Object { $_.Service.Name })
        if ($deps.Count) { $cmd += "; Start-Service $(Format-ServiceNames $deps)" }
    }
    Format-ServiceCommand $cmd
}

# The services of Svc:\ paths, as their items (ones that are gone are left out).
function Get-ServiceItem([string[]]$LiteralPath) {
    foreach ($n in Get-ServiceName $LiteralPath) {
        $s = Get-PcService -Name ([WildcardPattern]::Escape($n)) -ErrorAction Ignore
        if ($s) { ConvertTo-ServiceItem $s }
    }
}

<#
.SYNOPSIS
Asks before stopping (or restarting) the services of Svc:\ paths (the selection: $selPaths).
#>
function Show-ServiceStopDialog {
    param([Parameter(Position = 0)][string[]]$LiteralPath = $selPaths, [switch]$Restart)
    $items = @(Get-ServiceItem $LiteralPath)
    if ($items.Count -eq 0) { throw 'No service selected.' }
    $verb = if ($Restart) { 'Restart' } else { 'Stop' }
    $title = if ($items.Count -eq 1) { "$verb $($items[0].DisplayName)" } else { "$verb $($items.Count) services" }
    $label = if ($Restart) { 'Also restart the services that &depend on them' } else { 'Also stop the services that &depend on them' }
    # On by default only when there are such services: without it, their stop fails.
    $deps = @(Get-ServiceRunningDependents @($items.Name)).Count -gt 0
    if ($Restart) {
        Show-PcDialog -Title $title -OkLabel $verb -Items $items -Fields @(
            @{ Name = 'Dependents'; Label = $label; Type = 'Bool'; Default = $deps }
        ) -Preview {
            param($Values, $Items)
            Get-ServiceStopPlan $Values $Items -Restart
        } -Command {
            param($Values, $Items)
            Get-ServiceStopCommand $Values $Items -Restart
        }
    }
    else {
        Show-PcDialog -Title $title -OkLabel $verb -Items $items -Fields @(
            @{ Name = 'Dependents'; Label = $label; Type = 'Bool'; Default = $deps }
        ) -Preview {
            param($Values, $Items)
            Get-ServiceStopPlan $Values $Items
        } -Command {
            param($Values, $Items)
            Get-ServiceStopCommand $Values $Items
        }
    }
}

# The startup type dialog's rows: each service's type now and after.
function Get-ServiceStartupPlan($Values, $Items) {
    foreach ($i in $Items) {
        $now = if ($null -ne $i.StartType) { "$($i.StartType)" } else { '?' }
        $state = if ($now -eq $Values.StartupType) { 'muted' } else { 'changed' }
        [pscustomobject]@{ Name = $i.Name; 'Display name' = $i.DisplayName; Now = $now; New = $Values.StartupType; PcState = $state }
    }
}

# The command the startup type dialog types.
function Get-ServiceStartupCommand($Values, $Items) {
    $names = @($Items | ForEach-Object { $_.Name } | Select-Object -Unique)
    if ($names.Count -eq 0) { throw 'No service selected.' }
    if ($Values.StartupType -notin 'Automatic', 'AutomaticDelayedStart', 'Manual', 'Disabled') { throw "Unknown startup type: $($Values.StartupType)." }
    Format-ServiceCommand "Set-Service $(Format-ServiceNames $names) -StartupType $($Values.StartupType)"
}

<#
.SYNOPSIS
Asks for the startup type of the services of Svc:\ paths (the selection: $selPaths).
#>
function Show-ServiceStartupDialog {
    param([Parameter(Position = 0)][string[]]$LiteralPath = $selPaths)
    $items = @(Get-ServiceItem $LiteralPath)
    if ($items.Count -eq 0) { throw 'No service selected.' }
    $title = if ($items.Count -eq 1) { "Startup type of $($items[0].DisplayName)" } else { "Startup type of $($items.Count) services" }
    $current = "$($items[0].StartType)"
    if ($current -notin 'Automatic', 'AutomaticDelayedStart', 'Manual', 'Disabled') { $current = 'Manual' }
    Show-PcDialog -Title $title -OkLabel 'Set' -Items $items -Fields @(
        @{ Name = 'StartupType'; Label = '&Startup type'; Type = 'Choice'
           Options = 'Automatic', 'AutomaticDelayedStart', 'Manual', 'Disabled'; Default = $current }
    ) -Preview {
        param($Values, $Items)
        Get-ServiceStartupPlan $Values $Items
    } -Command {
        param($Values, $Items)
        Get-ServiceStartupCommand $Values $Items
    }
}

# ---------------------------------------------------------------- columns, colours, commands, keys, menu, hotlist

$svcScope = @{ Provider = 'PcScript'; Path = 'Svc:\' }

Register-PcColumn -Name 'Display name' @svcScope -Width 36 -Value { param($Item) $Item.DisplayName }
# Panels take three plugin columns: status and startup type share one ("Running · Auto"); the format view has both.
Register-PcColumn -Name Status @svcScope -Width 18 -Value { param($Item) Format-ServiceState $Item }
Register-PcColumn -Name Account @svcScope -Width 16 -Value {
    param($Item)
    # NT AUTHORITY\LocalService → LocalService; the format view has it whole.
    "$($Item.UserName)" -replace '^NT AUTHORITY\\', ''
}

# Colours (API 1.7): running green, starting or stopping orange, disabled dim.
Register-PcColor Services @svcScope -Item {
    param($Item)
    switch ("$($Item.Status)") {
        'Running' { return @{ Color = 'green' } }
        { $_ -like '*Pending' } { return @{ Color = 'orange' } }
    }
    if ("$($Item.StartType)" -eq 'Disabled') { @{ Dim = $true } }
}

# Start has no dialog: the command is typed as it is, inside Invoke-PcAdmin where the session is not elevated (the
# helper has the plugin's functions and the selection too).
if (Test-ServiceElevated) {
    Add-PcCommand svc-start { Start-Service -Name (Get-ServiceName $selPaths) } -Title 'Start service' @svcScope
}
else {
    Add-PcCommand svc-start { Invoke-PcAdmin { Start-Service -Name (Get-ServiceName $selPaths) } } -Title 'Start service' @svcScope
}
Add-PcCommand svc-stop { Show-ServiceStopDialog $selPaths } -Title 'Stop service…' -Silent @svcScope
Add-PcCommand svc-restart { Show-ServiceStopDialog $selPaths -Restart } -Title 'Restart service…' -Silent @svcScope
Add-PcCommand svc-startup { Show-ServiceStartupDialog $selPaths } -Title 'Service startup type…' -Silent @svcScope

Set-PcKey F8 svc-stop -Title 'Stop' @svcScope
Set-PcKey Del svc-stop @svcScope
Set-PcKey Shift+F8 svc-restart @svcScope
Set-PcKey Shift+Del svc-restart @svcScope
Set-PcKey Alt+Enter svc-startup @svcScope

Add-PcMenuItem 'Start' svc-start -Before 'Open' @svcScope
Add-PcMenuItem 'Stop…' svc-stop -Before 'Open' @svcScope
Add-PcMenuItem 'Restart…' svc-restart -Before 'Open' @svcScope
Add-PcMenuItem 'Startup type…' svc-startup -Before 'Open' @svcScope
Add-PcMenuItem -Separator -Before 'Open' @svcScope

Add-PcHotlistItem 'Services' 'Svc:\' -Icon settings
