# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Checks that the built app (src-tauri/target/release, which the installer packs) carries the shipped plugins in
# plugins/ next to the exe: every file under resources/plugins, and the plugins that must ship whatever that folder
# holds. Run after `pnpm build` (CI and the release workflow do).
param([string]$App = 'src-tauri/target/release', [string]$Plugins = 'plugins')

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$source = Join-Path $root 'resources/plugins'
$packed = Join-Path (Resolve-Path (Join-Path $root $App)) $Plugins
# Shipped and on by default: a package without them is broken.
$required = 'ShellExtensions/plugin.psd1', 'ShellExtensions/ShellExtensions.ps1', 'Azure/plugin.psd1', 'Azure/PwshCommander.Azure.dll', 'S3/plugin.psd1', 'S3/PwshCommander.S3.dll',
    'Sftp/plugin.psd1', 'Sftp/PwshCommander.Sftp.dll', 'Sftp/Renci.SshNet.dll', 'Sftp/BouncyCastle.Cryptography.dll',
    'Sftp/Microsoft.Extensions.Logging.Abstractions.dll', 'Sftp/Microsoft.Extensions.DependencyInjection.Abstractions.dll'

$sourceFiles = Get-ChildItem -LiteralPath $source -Recurse -File | ForEach-Object { [IO.Path]::GetRelativePath($source, $_.FullName) }
$missing = @(@($sourceFiles) + $required | ForEach-Object { $_ -replace '/', '\' } | Sort-Object -Unique |
    Where-Object { -not (Test-Path -LiteralPath (Join-Path $packed $_) -PathType Leaf) })
if ($missing) {
    Write-Error "The package lacks shipped plugin files (in $packed):`n  $($missing -join "`n  ")"
    exit 1
}
Get-ChildItem -LiteralPath $packed -Directory | ForEach-Object { "plugin packaged: $($_.Name)" }
