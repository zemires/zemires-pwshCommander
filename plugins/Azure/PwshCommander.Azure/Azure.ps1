# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Azure plugin entry script: the table view, the sign-in command, saved connections, menu entries and the hotlist entry.

# The table view of Az: items (Get-ChildItem in the terminal, the panel's format view). Appending the same file
# again on a reload replaces nothing twice.
Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Azure.format.ps1xml')

# Signs in for the tenant of the cursor item or the panel (Az:\<tenant>\...). It types the sign-in visibly in the
# terminal, so the browser prompt belongs to a command the user sees; nothing runs hidden.
Add-PcCommand azure-signin -Title 'Sign in to Azure…' {
    # $cur is the cursor item's path (a string outside the file system); $source the active panel's folder.
    $p = if ($cur) { "$cur" } elseif ($source) { "$source" } else { '' }
    # Az:\#name is a saved connection or the emulator, not a tenant.
    $t = if ($p -match '^(?:[^:]*::)?Az:[\\/]+([^\\/#][^\\/]*)') { $Matches[1] } else { '' }
    if (Get-Module -ListAvailable Az.Accounts) {
        if ($t) { Connect-AzAccount -Tenant $t } else { Connect-AzAccount }
    } else {
        if ($t) { az login --tenant $t } else { az login }
    }
}

<#
.SYNOPSIS
Saves a connection to a storage account or container, shown as Az:\#<name>.
.DESCRIPTION
Asks for the URL (with or without a SAS) or the connection string with hidden input, or takes it from the clipboard,
so it never is part of a command, the terminal's text or the history. The connection is tried, then kept in Windows
Credential Manager. A container without a SAS is read anonymously, an account without one with the Azure sign-in.
.PARAMETER FromClipboard
Takes the URL or connection string from the clipboard instead of asking.
.PARAMETER UseSignIn
Uses the Azure sign-in (Connect-AzAccount, az login) for a container without a SAS too.
.PARAMETER Tenant
The tenant whose sign-in is used, when it is not the default one.
.PARAMETER Force
Saves without asking, also when the connection does not work now, and replaces one of the same name.
.EXAMPLE
Add-AzureConnection backup
#>
function Add-AzureConnection {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)] [string] $Name,
        [switch] $FromClipboard,
        [string] $Container,
        [string] $Tenant,
        [switch] $UseSignIn,
        [switch] $Anonymous,
        [switch] $Force
    )
    try {
        if (-not $Name) { $Name = Read-Host 'Name of the connection' }
        $Name = [PwshCommander.Azure.Connections.AzureConnection]::CheckName($Name)
        $all = [PwshCommander.Azure.Connections.AzureConnections]::Shared
        if (-not $Force -and $all.Exists($Name) -and (Read-Host "There is already a connection #$Name. Replace it? [y/N]") -notmatch '^\s*y') { return }
        $text = if ($FromClipboard) { Get-Clipboard -Raw } else { Read-Host 'URL or connection string (input is hidden)' -MaskInput }
        $connection = [PwshCommander.Azure.Connections.AzureConnection]::Create($Name, $text, $Container, $Tenant, $UseSignIn, $Anonymous)
        $text = $null
        $problem = [PwshCommander.Azure.Connections.AzureConnections]::Test($connection)
        if ($problem) {
            Write-Warning "The connection does not work: $problem"
            if (-not $Force -and (Read-Host 'Save it anyway? [y/N]') -notmatch '^\s*y') { return }
        }
        $all.Save($connection)
    } catch {
        $e = $_.Exception
        while ($e -is [System.Management.Automation.MethodInvocationException] -and $e.InnerException) { $e = $e.InnerException }
        $PSCmdlet.WriteError([System.Management.Automation.ErrorRecord]::new([InvalidOperationException]::new($e.Message), 'AzureConnectionNotAdded', 'InvalidArgument', $Name))
        return
    }
    $place = $connection.Account + $(if ($connection.Container) { "/$($connection.Container)" })
    $until = if ($connection.Expires) { ", expires $($connection.Expires.ToString('g'))" }
    Write-Host "Saved Az:\#${Name}: $place, access $($connection.Access)$until."
    $connection | Select-Object Name, Path, Account, Container, Access, Expires
}

<#
.SYNOPSIS
Lists the saved connections of the Az: drive, never with their SAS or key.
#>
function Get-AzureConnection {
    [CmdletBinding()]
    param([Parameter(Position = 0)] [string] $Name)
    $damaged = [System.Collections.Generic.List[string]]::new()
    $found = [PwshCommander.Azure.Connections.AzureConnections]::Shared.Get($Name, [Action[string]] { param($m) $damaged.Add($m) })
    foreach ($m in $damaged) { Write-Warning $m }
    $found | Select-Object Name, Path, Account, Container, Access, Expires, Tenant, Endpoint
}

<#
.SYNOPSIS
Removes saved connections of the Az: drive, by name or path. Nothing in Azure is deleted.
#>
function Remove-AzureConnection {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory, Position = 0)] [Alias('LiteralPath')] [string[]] $Name)
    foreach ($n in $Name) {
        if (-not $PSCmdlet.ShouldProcess($n, 'Remove the saved connection (nothing in Azure is deleted)')) { continue }
        if (-not [PwshCommander.Azure.Connections.AzureConnections]::Shared.Remove($n)) { Write-Error "There is no saved connection '$n'." }
    }
}

Add-PcCommand azure-add-connection -Title 'Add Azure connection…' -Terminal { Add-AzureConnection }
Add-PcCommand azure-remove-connection -Title 'Remove Azure connection' -Provider Azure -Terminal { Remove-AzureConnection -LiteralPath $selPaths -Confirm }

# Blob and container items carry Url without a query (no SAS token).
# $sel holds plain path strings outside the file system, so the items are fetched from their paths.
Add-PcMenuItem 'Copy URL' { Set-Clipboard (@(Get-Item -LiteralPath $selPaths | ForEach-Object Url) -join "`r`n") } -Provider Azure -File
Add-PcMenuItem 'Add connection…' azure-add-connection -Provider Azure -Terminal
Add-PcMenuItem 'Sign in to Azure…' azure-signin -Provider Azure

Add-PcHotlistItem 'Azure' 'Az:\' -Icon cloud
