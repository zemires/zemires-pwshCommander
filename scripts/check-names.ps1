# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Checks that nothing a user sees names Tauri (docs/design/plans/2026-12-17-installer-switch.md): the
# installer's file name and version info, and the app exe as the installer holds it (name, version info).
# With -Install it also installs into a temporary folder, silently, checks the Apps entry, the shortcuts and
# the installed file names, then uninstalls again. Use -Install only on a machine without pwshCommander
# (CI): the installer writes the same Start menu and desktop shortcuts as an installed copy.
#   ./scripts/check-names.ps1 -Installer src-tauri/target/release/bundle/nsis/pwshCommander_0.0.0-dev_x64-setup.exe [-Install]
param(
    [Parameter(Mandatory)][string]$Installer,
    [string]$SevenZip = 'C:\Program Files\7-Zip\7z.exe',
    [switch]$Install
)

$ErrorActionPreference = 'Stop'
$setup = Get-Item -LiteralPath $Installer
$main = (Get-Content (Join-Path (Split-Path $PSScriptRoot) 'src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json).mainBinaryName
$problems = [Collections.Generic.List[string]]::new()

function Test-Text([string]$Where, [string]$Text) {
    if ($Text -match '(?i)tauri') { $problems.Add("$Where names Tauri: $Text") }
}

function Test-VersionInfo([IO.FileInfo]$File) {
    $v = $File.VersionInfo
    foreach ($field in 'FileDescription', 'ProductName', 'CompanyName', 'LegalCopyright', 'OriginalFilename', 'InternalName') {
        Test-Text "$($File.Name) $field" $v.$field
    }
    "$($File.Name): $($v.ProductName) · $($v.FileDescription) · $($v.CompanyName)"
}

Test-Text 'installer file name' $setup.Name
Test-VersionInfo $setup

$out = Join-Path ([IO.Path]::GetTempPath()) "pc-names-$([Guid]::NewGuid().ToString('N'))"
try {
    & $SevenZip e -y -bso0 "-o$out" $setup.FullName "$main.exe" -r
    if ($LASTEXITCODE -ne 0) { throw "7-Zip could not unpack $($setup.Name)" }
    $app = Get-Item -LiteralPath (Join-Path $out "$main.exe")
    Test-Text 'app exe name' $app.Name
    Test-VersionInfo $app
} finally {
    Remove-Item -LiteralPath $out -Recurse -Force -ErrorAction SilentlyContinue
}

if ($Install) {
    $dir = Join-Path ([IO.Path]::GetTempPath()) "pc-install-$([Guid]::NewGuid().ToString('N'))"
    $uninstallKeys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
    # NSIS takes /D= last and unquoted.
    Start-Process -FilePath $setup.FullName -ArgumentList '/S', "/D=$dir" -Wait
    try {
        if (-not (Test-Path -LiteralPath (Join-Path $dir "$main.exe"))) { throw "$main.exe was not installed into $dir" }
        Get-ChildItem -LiteralPath $dir -Recurse | ForEach-Object { Test-Text 'installed file' $_.FullName.Substring($dir.Length) }
        $entries = @(Get-ChildItem $uninstallKeys | ForEach-Object { Get-ItemProperty $_.PSPath } |
            Where-Object { "$($_.InstallLocation)$($_.UninstallString)" -like "*$dir*" })
        if ($entries.Count -ne 1) { $problems.Add("expected one Apps entry for $dir, found $($entries.Count)") }
        foreach ($e in $entries) {
            Test-Text 'Apps entry key' $e.PSChildName
            foreach ($field in 'DisplayName', 'Publisher', 'DisplayIcon', 'UninstallString') { Test-Text "Apps entry $field" $e.$field }
            "Apps entry: $($e.PSChildName) · $($e.DisplayName) $($e.DisplayVersion) · $($e.Publisher)"
        }
        $links = @(
            Get-ChildItem ([Environment]::GetFolderPath('Programs')), ([Environment]::GetFolderPath('Desktop')) -Recurse -Filter *.lnk -ErrorAction SilentlyContinue |
                Where-Object { (New-Object -ComObject WScript.Shell).CreateShortcut($_.FullName).TargetPath -like "$dir*" })
        if (-not $links) { $problems.Add('no shortcut points at the installed app') }
        $links | ForEach-Object { Test-Text 'shortcut' $_.Name; "shortcut: $($_.FullName)" }
    } finally {
        $uninstaller = Join-Path $dir 'uninstall.exe'
        if (Test-Path -LiteralPath $uninstaller) {
            # The NSIS uninstaller copies itself to %TEMP% and returns at once: wait until it removed itself.
            Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait
            $until = (Get-Date).AddSeconds(60)
            while ((Test-Path -LiteralPath $uninstaller) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }
        }
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($problems.Count) {
    Write-Error ("Tauri shows to users:`n  " + ($problems -join "`n  "))
    exit 1
}
'No Tauri name where users look.'
