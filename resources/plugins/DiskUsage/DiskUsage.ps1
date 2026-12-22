# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Disk usage (#33): the panel's usage view (the app's action usageView) on a key and in the toolbar, and a report in
# the terminal on the bridge's Get-PcFolderUsage (plugin API 1.6).

function Format-DiskUsageSize([long]$Bytes) {
    if ($Bytes -lt 1KB) { return "$Bytes B" }
    [double]$v = $Bytes
    foreach ($u in 'KB', 'MB', 'GB', 'TB') {
        $v /= 1KB
        if ($v -lt 1KB -or $u -eq 'TB') { return '{0:0.#} {1}' -f $v, $u }
    }
}

# The largest items of a folder as a table with text bars: Show-DiskUsage, Show-DiskUsage D:\ -First 40.
function Show-DiskUsage {
    param([string]$LiteralPath = '.', [ValidateRange(1, 1000)][int]$First = 25)
    $items = @(Get-PcFolderUsage -LiteralPath $LiteralPath)
    if ($items.Count -eq 0) { return }
    $max = ($items | Measure-Object Size -Maximum).Maximum
    $items | Select-Object -First $First |
        Format-Table @{ n = 'Name'; e = { if ($_.IsFolder) { $_.Name + '\' } else { $_.Name } } },
            @{ n = 'On disk'; a = 'Right'; e = { Format-DiskUsageSize $_.Size } },
            @{ n = '%'; a = 'Right'; e = { '{0:0.0}' -f $_.Percent } },
            @{ n = ''; e = { '■' * [int][math]::Ceiling(20 * $_.Size / [math]::Max(1, $max)) } },
            @{ n = 'Files'; a = 'Right'; e = { $_.Files } } -AutoSize
}

Add-PcCommand diskusage-report { Show-DiskUsage -LiteralPath $source } -Title 'Disk usage report in the terminal' -Provider FileSystem
Set-PcKey Ctrl+Shift+F2 usageView -Provider FileSystem
Add-PcToolbarItem 'Disk usage' usageView -Tooltip 'Folder sizes on disk, largest first' -After 'Swap'
