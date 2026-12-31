# SPDX-License-Identifier: MIT-0
# Copyright (c) zemires GmbH, CH-Baden

<#
.SYNOPSIS
Checks a pwshCommander plugin outside the app, as the app would load it (Test-PcPlugin), and prints the result as JSON.
.DESCRIPTION
Run it in a pwsh of its own, once per check: pwsh -NoProfile -File Test-Plugin.ps1 <plugin folder>
The plugin's top level really runs. Exit code 0: no problems; 1: problems, listed in the JSON; 2: could not check,
the reason is on stderr.
.PARAMETER Path
The plugin's folder, the one that holds plugin.psd1.
.PARAMETER Bridge
The app's bridge folder. By default the one of the installed app.
#>
param([Parameter(Position = 0)][string]$Path, [string]$Bridge)

function Stop-Check([string]$Message) {
    [Console]::Error.WriteLine($Message)
    exit 2
}

if ($PSVersionTable.PSVersion -lt [version]'7.4.6') {
    Stop-Check "PowerShell 7.4.6 or later is needed (this is $($PSVersionTable.PSVersion)): run it with pwsh."
}
if (-not $Path) { Stop-Check 'Usage: pwsh -NoProfile -File Test-Plugin.ps1 <plugin folder>' }
if (-not (Test-Path -LiteralPath (Join-Path $Path 'plugin.psd1') -PathType Leaf)) { Stop-Check "$Path has no plugin.psd1." }

# What the app wrote when it installed this skill: its bridge folder and its version.
$installed = $null
$manifest = Join-Path (Split-Path $PSScriptRoot) 'skill.json'
if (Test-Path -LiteralPath $manifest) {
    try { $installed = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json } catch { $installed = $null }
}

$folders = if ($Bridge) { $Bridge }
else {
    $installed.bridge
    Join-Path $env:LOCALAPPDATA 'Programs\pwshCommander\bridge'
    $entry = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\pwshCommander' -ErrorAction Ignore
    if ($entry.InstallLocation) { Join-Path $entry.InstallLocation.Trim('"') 'bridge' }
}
$dll = $folders | Where-Object { $_ } | ForEach-Object { Join-Path $_ 'PwshCommander.Bridge.dll' } |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $dll) {
    Stop-Check "PwshCommander.Bridge.dll was not found: install pwshCommander, or name the app's bridge folder with -Bridge."
}

# MinAppVersion is checked against the installed app.
if (-not $env:PWSHCMD_VERSION -and $installed.appVersion) { $env:PWSHCMD_VERSION = $installed.appVersion }

# Only the JSON goes to stdout, whatever the plugin writes to the console while it loads.
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$stdout = [Console]::Out
[Console]::SetOut([IO.TextWriter]::Null)
try {
    Import-Module ([WildcardPattern]::Escape($dll)) -ErrorAction Stop
    $result = Test-PcPlugin -Path $Path -ErrorAction Stop 3>$null
}
catch { Stop-Check $_.Exception.Message }
finally { [Console]::SetOut($stdout) }

$stdout.WriteLine(($result | ConvertTo-Json -Depth 3))
$stdout.Flush()
if ($result.Status -eq 'ok' -and -not $result.Problems) { exit 0 }
exit 1
