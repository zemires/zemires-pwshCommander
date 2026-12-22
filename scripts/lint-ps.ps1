# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Runs PSScriptAnalyzer over the repository's PowerShell (every tracked .ps1, .psm1 and .psd1) with
# PSScriptAnalyzerSettings.psd1, and fails when it finds anything. `pnpm lint:ps`; CI's `pwsh-lint` job runs it with
# -Annotate, which also writes each finding as a GitHub annotation on the file and line.
# Needs the module: Install-PSResource PSScriptAnalyzer -Version 1.25.0 (the version CI pins).
param([switch]$Annotate)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
if (-not (Get-Module PSScriptAnalyzer)) {
    if (-not (Get-Module -ListAvailable PSScriptAnalyzer)) {
        throw 'PSScriptAnalyzer is not installed: Install-PSResource PSScriptAnalyzer -Version 1.25.0'
    }
    Import-Module PSScriptAnalyzer
}
$settings = Join-Path $root 'PSScriptAnalyzerSettings.psd1'
$files = @(git -C $root ls-files '*.ps1' '*.psm1' '*.psd1')
if ($LASTEXITCODE -ne 0) { throw 'git ls-files failed' }

$findings = @(foreach ($file in $files) { Invoke-ScriptAnalyzer -Path (Join-Path $root $file) -Settings $settings })
foreach ($f in $findings) {
    $path = [IO.Path]::GetRelativePath($root, $f.ScriptPath).Replace('\', '/')
    "${path}:$($f.Line):$($f.Column) $($f.Severity) $($f.RuleName): $($f.Message)"
    if ($Annotate) {
        $level = if ($f.Severity -eq 'Error' -or $f.Severity -eq 'ParseError') { 'error' } else { 'warning' }
        $message = $f.Message -replace '%', '%25' -replace "`r", '%0D' -replace "`n", '%0A'
        "::${level} file=$path,line=$($f.Line),col=$($f.Column),title=$($f.RuleName)::$message"
    }
}
"PSScriptAnalyzer $((Get-Module PSScriptAnalyzer).Version): $($files.Count) files, $($findings.Count) findings"
if ($findings.Count -gt 0) { exit 1 }
