# Checksums: a sample pwshCommander plugin (docs/plugins.md walks through it).
#
# Loaded statement by statement in the main session, in every listing runspace and in the administrator helper.
# Keep the top level to definitions: functions, settings, Add-Pc… / Set-PcKey calls. No output, no side effects.

# --- Settings -------------------------------------------------------------------------------------------------
# $PcPlugin describes this plugin while this file loads (Name, Version, Dir…); it is gone afterwards, so keep what
# the functions need in a $script: variable, named after the plugin ($script: variables of all plugins share the
# session's global scope). A plain variable like $settings stays private to this file.
$script:ChecksumsAlgorithm = 'SHA256'
$settings = Join-Path $PcPlugin.Dir 'settings.psd1'
if (Test-Path -LiteralPath $settings) {
    $script:ChecksumsAlgorithm = (Import-PowerShellDataFile -LiteralPath $settings).Algorithm
}

# --- Functions ------------------------------------------------------------------------------------------------
# Functions become global: key bindings, menu entries and the user's own commands can call them.

<#
.SYNOPSIS
Computes the checksum of files (the algorithm from the plugin's settings, SHA256 by default).
#>
function Get-PcChecksum {
    param(
        [Parameter(Mandatory, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('FullName', 'PSPath')]
        [string[]]$Path,
        [ValidateSet('SHA1', 'SHA256', 'SHA384', 'SHA512', 'MD5')]
        [string]$Algorithm = $script:ChecksumsAlgorithm
    )
    process {
        foreach ($p in $Path) {
            if (Test-Path -LiteralPath $p -PathType Leaf) {
                $h = Get-FileHash -LiteralPath $p -Algorithm $Algorithm
                [pscustomobject]@{ Name = Split-Path -Leaf $p; Algorithm = $h.Algorithm; Hash = $h.Hash; Path = $h.Path }
            }
        }
    }
}

<#
.SYNOPSIS
Puts "<hash>  <name>" lines for the files on the clipboard (the format sha256sum and SHA256SUMS files use).
#>
function Copy-PcChecksum([string[]]$Path) {
    $lines = Get-PcChecksum -Path $Path | ForEach-Object { "$($_.Hash.ToLowerInvariant())  $($_.Name)" }
    Set-Clipboard -Value ($lines -join "`r`n")
    Write-Host "Copied $(@($lines).Count) checksum(s) to the clipboard."
}

<#
.SYNOPSIS
Checks the files a checksum file lists ("<hash>  <name>" or "<hash> *<name>" lines, names relative to it).
The algorithm follows from the hash length.
#>
function Test-PcChecksumFile([string]$Path) {
    $dir = Split-Path -Parent $Path
    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -notmatch '^\s*([0-9a-fA-F]+)\s+\*?(.+?)\s*$') { continue }
        $expected, $name = $Matches[1], $Matches[2]
        $algorithm = @{ 32 = 'MD5'; 40 = 'SHA1'; 64 = 'SHA256'; 96 = 'SHA384'; 128 = 'SHA512' }[$expected.Length]
        $file = Join-Path $dir $name
        $actual = if ($algorithm -and (Test-Path -LiteralPath $file -PathType Leaf)) { (Get-FileHash -LiteralPath $file -Algorithm $algorithm).Hash }
        [pscustomobject]@{ Name = $name; Ok = $actual -eq $expected; Expected = $expected; Actual = $actual }
    }
}

# --- Commands, keys, menu, toolbar ----------------------------------------------------------------------------
# A scriptblock binding is sent as text and runs in the session when used, typed in the terminal (-Silent: not
# typed). It sees the selection variables: $sel, $selPaths, $cur, $other, $otherPaths, $target, $source.

Add-PcCommand checksums-show -Title 'Checksums: show for the selection' {
    Get-PcChecksum -Path $selPaths | Format-Table Hash, Name -AutoSize
}
Add-PcCommand checksums-copy -Title 'Checksums: copy to the clipboard' -Silent {
    Copy-PcChecksum -Path $selPaths
}
Add-PcCommand checksums-verify -Title 'Checksums: verify the checksum file under the cursor' {
    Test-PcChecksumFile -Path $cur.FullName | Format-Table Ok, Name -AutoSize
}

Set-PcKey Ctrl+Shift+H checksums-show

# The item context menu: -File shows an entry for files only, -Extension for those extensions only.
Add-PcMenuItem "Checksum ($script:ChecksumsAlgorithm)" checksums-show -File -After 'Pack…'
Add-PcMenuItem 'Verify checksums' checksums-verify -Extension sha256, sha256sums, md5 -After "Checksum ($script:ChecksumsAlgorithm)"

# The title bar's toolbar: an icon name from the list in the default keys.ps1, or a character.
Add-PcToolbarItem 'Checksums' checksums-show -Icon hash -Tooltip 'Checksums of the selected files'
