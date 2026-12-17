# Checks that the packaged app (dist/win-unpacked, which the installer packs as it is) carries the shipped plugins:
# every file under resources/plugins, and the plugins that must ship whatever that folder holds.
# Run after `pnpm dist` or `pnpm dist:dir` (CI and the release workflow do). The Tauri build keeps them in plugins/
# next to the exe: -App src-tauri/target/release -Plugins plugins (ci.yml, release.yml).
param([string]$App = 'dist/win-unpacked', [string]$Plugins = 'resources/plugins')

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$source = Join-Path $root 'resources/plugins'
$packed = Join-Path (Resolve-Path (Join-Path $root $App)) $Plugins
# Shipped and on by default: a package without them is broken.
$required = 'ShellExtensions/plugin.psd1', 'ShellExtensions/ShellExtensions.ps1', 'Azure/plugin.psd1', 'Azure/PwshCommander.Azure.dll'

$sourceFiles = Get-ChildItem -LiteralPath $source -Recurse -File | ForEach-Object { [IO.Path]::GetRelativePath($source, $_.FullName) }
$missing = @(@($sourceFiles) + $required | ForEach-Object { $_ -replace '/', '\' } | Sort-Object -Unique |
    Where-Object { -not (Test-Path -LiteralPath (Join-Path $packed $_) -PathType Leaf) })
if ($missing) {
    Write-Error "The package lacks shipped plugin files (in $packed):`n  $($missing -join "`n  ")"
    exit 1
}
Get-ChildItem -LiteralPath $packed -Directory | ForEach-Object { "plugin packaged: $($_.Name)" }
