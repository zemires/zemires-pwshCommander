# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

<#
.SYNOPSIS
    Runs the viewer's camera raw preview reader (#166, RawPreview.cs) over a folder of real raw files.
.DESCRIPTION
    Real camera samples are not committed (size, licences); this checks the reader against your own files. For each
    raw file it prints the container, where the preview is, its size and the raw's orientation; files without a
    preview this reader knows are listed with "-". Build the bridge first (pnpm bridge).
.EXAMPLE
    pwsh scripts/raw-preview.ps1 D:\Photos\2026-12-card
#>
param(
    [Parameter(Mandatory)] [string] $Folder,
    [switch] $Recurse
)
$ErrorActionPreference = 'Stop'
$dll = Join-Path $PSScriptRoot '..\resources\bridge\PwshCommander.Bridge.dll'
Add-Type -LiteralPath (Resolve-Path $dll)
$raw = 'raf', 'dng', 'nef', 'nrw', 'cr2', 'cr3', 'crw', 'arw', 'srf', 'sr2', 'orf', 'rw2', 'pef', 'srw', '3fr', 'iiq', 'erf', 'mos', 'mef', 'x3f'
Get-ChildItem -LiteralPath $Folder -File -Recurse:$Recurse |
    Where-Object { $raw -contains $_.Extension.TrimStart('.').ToLowerInvariant() } |
    ForEach-Object {
        $t = [Diagnostics.Stopwatch]::StartNew()
        try { $f = [PwshCommander.Bridge.RawPreview]::Find($_.FullName); $err = $null } catch { $f = $null; $err = $_.Exception.Message }
        [pscustomobject]@{
            Name        = $_.Name
            Container   = if ($f) { $f.Container } else { '-' }
            Preview     = if ($f) { '{0} x {1}' -f $f.Width, $f.Height } else { $err ?? '-' }
            KB          = if ($f) { [math]::Round($f.Length / 1KB) } else { $null }
            Orientation = if ($f) { $f.Orientation } else { $null }
            OwnExif     = if ($f) { $f.OwnOrientation } else { $null }
            Ms          = $t.ElapsedMilliseconds
        }
    } | Format-Table -AutoSize
