# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# SFTP plugin entry script: the table view, hosts, sign-in, menu entries and the hotlist entry. Connect-SftpHost is a
# cmdlet of the module. Nothing here holds a password or a key.

if (-not (Get-FormatData PwshCommander.Sftp.Item -ErrorAction Ignore)) {
    try { Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Sftp.format.ps1xml') -ErrorAction Stop } catch { if ($Error.Count) { $Error.RemoveAt(0) } }
}

# The host folder of a path on the SFTP: drive (SFTP:\<host>\...), or ''.
function Get-SftpHostFolder([string] $Path) {
    if ($Path -match '^(?:[^:]*::)?SFTP:[\\/]+([^\\/]+)') { $Matches[1] } else { '' }
}

<#
.SYNOPSIS
Remembers an SSH host for the SFTP: drive. Hosts of ~/.ssh/config are there without it.
.EXAMPLE
Add-SftpHost me@web01:2222
#>
function Add-SftpHost {
    [CmdletBinding()]
    param([Parameter(Mandatory, Position = 0)] [string[]] $Name)
    foreach ($n in $Name) {
        try { Get-Item -LiteralPath ([PwshCommander.Sftp.SftpCatalog]::AddHost($n)) }
        catch { Write-Error -Message $_.Exception.GetBaseException().Message -Category InvalidArgument -TargetObject $n }
    }
}

<#
.SYNOPSIS
Forgets remembered hosts, by name or path. Nothing on the host changes, and ~/.ssh/config is never written.
#>
function Remove-SftpHost {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory, Position = 0)] [Alias('LiteralPath')] [string[]] $Name)
    foreach ($n in $Name) {
        if (-not $PSCmdlet.ShouldProcess($n, 'Forget the host (nothing on it changes)')) { continue }
        if (-not [PwshCommander.Sftp.SftpCatalog]::RemoveHost($n)) { Write-Error "$n is not a remembered host (those of ~/.ssh/config are removed there)." }
    }
}

<#
.SYNOPSIS
Removes the password saved for hosts in Windows Credential Manager.
#>
function Remove-SftpCredential {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory, Position = 0)] [Alias('LiteralPath')] [string[]] $Name)
    foreach ($n in $Name) {
        if (-not $PSCmdlet.ShouldProcess($n, 'Remove the saved password')) { continue }
        try { if (-not [PwshCommander.Sftp.SftpCatalog]::RemoveCredential($n)) { Write-Warning "No password is saved for $n." } }
        catch { Write-Error -Message $_.Exception.GetBaseException().Message -TargetObject $n }
    }
}

# The drive path of the remote home folder on the host of a path.
function Get-SftpHome {
    [CmdletBinding()]
    param([Parameter(Mandatory, Position = 0)] [Alias('LiteralPath')] [string] $Name)
    try { [PwshCommander.Sftp.SftpCatalog]::HomePath($Name) }
    catch { $PSCmdlet.ThrowTerminatingError([System.Management.Automation.ErrorRecord]::new($_.Exception.GetBaseException(), 'SftpHome', 'ConnectionError', $Name)) }
}

<#
.SYNOPSIS
Opens a terminal tab with Windows' own ssh on the host of a path of the SFTP: drive, in that folder.
.DESCRIPTION
Without -Path: the current folder. On the host itself (SFTP:\web01) the shell starts where the server puts you. ssh reads
the same ~/.ssh/config, agent and known_hosts as the drive, and asks for a password itself.
.EXAMPLE
Open-SftpShell SFTP:\web01\var\log
#>
function Open-SftpShell {
    [CmdletBinding()]
    param([Parameter(Position = 0)] [Alias('LiteralPath', 'PSPath')] [string] $Path)
    if (-not $Path) { $Path = (Get-Location).Path }
    $folder = Get-SftpHostFolder $Path
    if (-not $folder) { Write-Error "Not a host or folder of the SFTP: drive: $Path" -Category InvalidArgument -TargetObject $Path; return }
    if (-not (Get-Command ssh -CommandType Application -ErrorAction Ignore)) {
        Write-Error -Category NotInstalled -TargetObject $Path -Message ('ssh.exe, the OpenSSH client of Windows, was not found. Install it from an administrator terminal, then open a new tab: ' +
            'Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0')
        return
    }
    try { $command = [PwshCommander.Sftp.SftpCatalog]::ShellCommand($Path) }
    catch { Write-Error -Message $_.Exception.GetBaseException().Message -Category InvalidArgument -TargetObject $Path; return }
    New-PcSession -Command $command -Title "ssh $folder"
}

function Show-SftpAddHost {
    Show-PcDialog -Title 'Add SFTP host' -OkLabel 'Add' -Fields @(
        @{ Name = 'Computer'; Label = '&Host' }
        @{ Name = 'User'; Label = '&User'; Default = [Environment]::UserName }
        @{ Name = 'Port'; Label = '&Port'; Type = 'Number'; Default = 22; Min = 1; Max = 65535 }
    ) -Command {
        param($Values)
        $name = "$("$($Values.User)".Trim())@$("$($Values.Computer)".Trim()):$([int]$Values.Port)"
        $spec = $null
        if (-not [PwshCommander.Sftp.Config.HostSpec]::TryParse($name, [ref]$spec)) { throw "Not a host: $name. Type $([PwshCommander.Sftp.Config.HostSpec]::Expected)." }
        "Add-SftpHost $([PwshCommander.Bridge.Engine]::Quote($name))"
    }
}

# $cur is the cursor item's path (a string outside the file system), $source the active panel's folder.
Add-PcCommand sftp-connect -Title 'Connect to SFTP host…' -Provider SFTP -Terminal {
    $p = @("$source", "$cur") | Where-Object { Get-SftpHostFolder $_ } | Select-Object -First 1
    if ($p) { Connect-SftpHost (Get-SftpHostFolder $p) } else { Write-Warning 'Put the cursor on a host first.' }
}
Add-PcCommand sftp-home -Title 'Go to the remote home folder' -Provider SFTP {
    $p = @("$source", "$cur") | Where-Object { Get-SftpHostFolder $_ } | Select-Object -First 1
    if ($p) { Set-Location -LiteralPath (Get-SftpHome $p) }
}
Add-PcCommand sftp-shell -Title 'Open SSH terminal in this folder' -Provider SFTP {
    $p = @("$source", "$cur") | Where-Object { Get-SftpHostFolder $_ } | Select-Object -First 1
    if ($p) { Open-SftpShell $p } else { Write-Warning 'Put the cursor on a host first.' }
}
Add-PcCommand sftp-add-host -Title 'Add SFTP host…' { Show-SftpAddHost }
Add-PcCommand sftp-remove-host -Title 'Forget SFTP host' -Provider SFTP { Remove-SftpHost -LiteralPath $selPaths }

Set-PcKey Alt+Home sftp-home -Provider SFTP

Add-PcMenuItem 'Connect…' sftp-connect -Provider SFTP -Terminal
Add-PcMenuItem 'Open SSH terminal' { Open-SftpShell $selPaths[0] } -Provider SFTP -Directory
Add-PcMenuItem 'Go to the remote home folder' sftp-home -Provider SFTP
Add-PcMenuItem 'Copy SFTP URL' { Set-Clipboard (@(Get-Item -LiteralPath $selPaths | ForEach-Object Url) -join "`r`n") } -Provider SFTP
Add-PcMenuItem 'Add SFTP host…' sftp-add-host -Provider SFTP
Add-PcMenuItem 'Forget SFTP host' sftp-remove-host -Provider SFTP -Directory

Add-PcHotlistItem 'SFTP' 'SFTP:\' -Icon server
