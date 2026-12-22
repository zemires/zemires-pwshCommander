# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# CloudDrives: cloud folders (OneDrive, Dropbox, Google Drive for desktop, other Cloud Files providers) in the
# drive menu, and where files can stay online only (Files On-Demand) a Cloud column and the commands
# "Always keep on this device", "Free up space" and "Stop always keeping". Script only, shipped and on by default.
# Built on the bridge's Get-PcCloudRoot, Get-PcCloudState and Set-PcCloudState (plugin API 1.6).
# The folders are read when the plugins load: Reload plugins after installing or signing in to a client.

<#
.SYNOPSIS
A drive name for a cloud folder: the folder's name with spaces and other characters as '-' (OneDrive - Contoso
→ OneDrive-Contoso), GoogleDrive for Google Drive's "My Drive", '-2', '-3'… when the name is taken.
#>
function ConvertTo-CloudDriveName {
    param([Parameter(Mandatory)]$Root, [System.Collections.Generic.HashSet[string]]$Taken)
    $leaf = Split-Path -Leaf $Root.Path.TrimEnd('\')
    $base = if ($Root.Provider -eq 'GoogleDrive' -or -not $leaf -or $leaf -eq 'My Drive') { $Root.Provider } else { $leaf }
    $base = ($base -replace '[^\w]+', '-').Trim('-')
    if (-not $base) { $base = 'Cloud' }
    $name = $base
    for ($i = 2; $Taken -and $Taken.Contains($name); $i++) { $name = "$base-$i" }
    $name
}

<#
.SYNOPSIS
The Cloud column's symbol for an item, as Explorer's status icons: ☁ online-only, ✓ available on this device,
● always keep on this device; nothing outside a cloud folder.
#>
function Get-CloudStateText {
    param($Item)
    if ($Item -isnot [System.IO.FileSystemInfo]) { return '' }
    switch ((Get-PcCloudState -InputObject $Item).State) {
        'OnlineOnly' { [string][char]0x2601 }
        'Available' { [string][char]0x2713 }
        'AlwaysKeep' { [string][char]0x25CF }
        default { '' }
    }
}

$cloudRoots = @(Get-PcCloudRoot)

# ---------------------------------------------------------------- drives (the drive menu, cd OneDrive: in the terminal)
# $global:CloudDrives: the drives this plugin made (name → folder), so a reload knows its own drive from one of
# the user's of the same name; the loader replaces the plugin's own when the folder moved.
$madeBefore = if ($global:CloudDrives -is [hashtable]) { $global:CloudDrives } else { @{} }
$made = @{}
$taken = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($root in $cloudRoots) {
    $name = ConvertTo-CloudDriveName $root $taken
    # A drive of that name the plugin did not make, for another folder (the user's own): the next free name.
    while (($d = Get-PSDrive -Name $name -ErrorAction Ignore) -and -not $madeBefore.ContainsKey($name) -and
        -not ($d.Provider.Name -eq 'FileSystem' -and $d.Root.TrimEnd('\') -eq $root.Path.TrimEnd('\'))) {
        [void]$taken.Add($name)
        $name = ConvertTo-CloudDriveName $root $taken
    }
    [void]$taken.Add($name)
    New-PSDrive -Name $name -PSProvider FileSystem -Root $root.Path -Description $root.Name | Out-Null
    $made[$name] = $root.Path
}
$global:CloudDrives = $made

Add-PcHotlistItem 'Cloud drives' -Icon cloud -Items {
    Get-PcCloudRoot | ForEach-Object { [pscustomobject]@{ Title = $_.Name; Path = $_.Path; Icon = 'cloud' } }
}

# ---------------------------------------------------------------- Files On-Demand: column, commands, menu
$onDemand = @($cloudRoots | Where-Object OnDemand | ForEach-Object Path)
if ($onDemand.Count -gt 0) {
    $cloudScope = @{ Provider = 'FileSystem'; Path = $onDemand }

    # Two characters wide, headed by the cloud symbol itself (a "Cloud" header would be cut).
    Register-PcColumn -Name ([string][char]0x2601) @cloudScope -Width 2 -Value { param($Item) Get-CloudStateText $Item }

    Add-PcCommand cloud-keep { Set-PcCloudState -LiteralPath $selPaths -State AlwaysKeep } -Title 'Always keep on this device' @cloudScope
    Add-PcCommand cloud-free { Set-PcCloudState -LiteralPath $selPaths -State OnlineOnly } -Title 'Free up space' @cloudScope
    Add-PcCommand cloud-auto { Set-PcCloudState -LiteralPath $selPaths -State Available } -Title 'Stop always keeping on this device' @cloudScope

    Add-PcMenuItem 'Always keep on this device' cloud-keep -After 'Calculate size' @cloudScope
    Add-PcMenuItem 'Free up space' cloud-free -After 'Always keep on this device' @cloudScope
    Add-PcMenuItem 'Stop always keeping' cloud-auto -After 'Free up space' @cloudScope
}
