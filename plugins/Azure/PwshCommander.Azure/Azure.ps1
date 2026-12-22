# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Azure plugin entry script: the table view, the sign-in command, menu entries and the hotlist entry.

# The table view of Az: items (Get-ChildItem in the terminal, the panel's format view). Appending the same file
# again on a reload replaces nothing twice.
Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Azure.format.ps1xml')

# Signs in for the tenant of the cursor item or the panel (Az:\<tenant>\...). It types the sign-in visibly in the
# terminal, so the browser prompt belongs to a command the user sees; nothing runs hidden.
Add-PcCommand azure-signin -Title 'Sign in to Azure…' {
    # $cur is the cursor item's path (a string outside the file system); $source the active panel's folder.
    $p = if ($cur) { "$cur" } elseif ($source) { "$source" } else { '' }
    $t = if ($p -match '^(?:[^:]*::)?Az:[\\/]+([^\\/]+)') { $Matches[1] } else { '' }
    if (Get-Module -ListAvailable Az.Accounts) {
        if ($t) { Connect-AzAccount -Tenant $t } else { Connect-AzAccount }
    } else {
        if ($t) { az login --tenant $t } else { az login }
    }
}

# Blob and container items carry Url without a query (no SAS token).
# $sel holds plain path strings outside the file system, so the items are fetched from their paths.
Add-PcMenuItem 'Copy URL' { Set-Clipboard (@(Get-Item -LiteralPath $selPaths | ForEach-Object Url) -join "`r`n") } -Provider Azure -File
Add-PcMenuItem 'Sign in to Azure…' azure-signin -Provider Azure

Add-PcHotlistItem 'Azure' 'Az:\' -Icon cloud
