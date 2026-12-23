# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# OhMyPosh: the terminal's prompt with Oh My Posh (https://ohmyposh.dev), shipped with pwshCommander.
# Design: docs/design/specs/2026-12-23-oh-my-posh-design.md
#
#   "Oh My Posh prompt…" (ohmyposh; palette): a dialog with the theme; OK types Enable-OhMyPosh. When Oh My Posh is
#   not installed, the same dialog asks to install it and types the winget line first.
#   "Turn off the Oh My Posh prompt" (ohmyposh-off) types Disable-OhMyPosh.
#   "Edit the Oh My Posh theme" (ohmyposh-edit) types Edit-OhMyPoshTheme.
#
# Off until the user turns it on. The setting is ohmyposh.psd1 next to the user's keys.ps1 (%APPDATA%\pwshCommander);
# $PROFILE is never edited. Function names avoid Oh My Posh's own *-Posh* functions.

$script:OhMyPoshShippedTheme = Join-Path $PcPlugin.Dir 'pwshCommander.omp.json'
$script:OhMyPoshInstallLine = 'winget install JanDeDobbeleer.OhMyPosh --source winget'
# Oh My Posh's name of the font whose family (CaskaydiaCove) the terminal falls back to for icons.
$script:OhMyPoshFontLine = 'oh-my-posh font install CascadiaCode'

# ---------------------------------------------------------------- settings

# The user's folder: where keys.ps1 is, else %APPDATA%\pwshCommander.
function Get-OhMyPoshFolder {
    if ($env:PWSHCMD_KEYS) { return [IO.Path]::GetDirectoryName($env:PWSHCMD_KEYS) }
    Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'pwshCommander'
}

# The saved setting: Enabled, and Theme ('' = the shipped theme, so an app update reaches it).
function Get-OhMyPoshSetting {
    $file = Join-Path (Get-OhMyPoshFolder) 'ohmyposh.psd1'
    $data = if (Test-Path -LiteralPath $file -PathType Leaf) { Import-PowerShellDataFile -LiteralPath $file } else { @{} }
    [pscustomobject]@{ Enabled = [bool]$data.Enabled; Theme = [string]$data.Theme }
}

function Save-OhMyPoshSetting([bool]$Enabled, [string]$Theme) {
    $dir = Get-OhMyPoshFolder
    $null = [IO.Directory]::CreateDirectory($dir)
    $lines = @(
        '# pwshCommander: the Oh My Posh prompt (Enable-OhMyPosh and Disable-OhMyPosh write this file).'
        '@{'
        "    Enabled = `$$($Enabled.ToString().ToLowerInvariant())"
        '    # The theme file; empty: the pwshCommander theme that comes with the app.'
        "    Theme   = $([PwshCommander.Bridge.Engine]::Quote($Theme))"
        '}'
    )
    [IO.File]::WriteAllText((Join-Path $dir 'ohmyposh.psd1'), ($lines -join "`r`n") + "`r`n", [Text.UTF8Encoding]::new($false))
}

# ---------------------------------------------------------------- program, theme, font

# The path of oh-my-posh.exe: PATH first, then where winget puts it (the MSIX package's alias, or the folder of the
# installer before it), since a session started before the install may not have that folder on PATH.
function Find-OhMyPosh {
    $cmd = Get-Command oh-my-posh -CommandType Application -ErrorAction Ignore | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    if (-not $env:LOCALAPPDATA) { return }
    foreach ($dir in 'Microsoft\WindowsApps', 'Programs\oh-my-posh\bin') {
        $exe = Join-Path $env:LOCALAPPDATA "$dir\oh-my-posh.exe"
        if ([IO.File]::Exists($exe)) { return $exe }
    }
}

# A theme as the full path of an existing file; '' is the shipped theme.
function Resolve-OhMyPoshTheme([string]$Theme) {
    if (-not $Theme) { return $script:OhMyPoshShippedTheme }
    $provider = $null
    $drive = $null
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Theme, [ref]$provider, [ref]$drive)
    if ($provider.Name -ne 'FileSystem' -or -not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "Oh My Posh theme not found: $Theme" }
    $full
}

# Whether a font the terminal falls back to for icons is installed (FALLBACK in Terminal.tsx).
function Test-OhMyPoshFont {
    foreach ($root in 'HKCU:', 'HKLM:') {
        $key = Get-Item -LiteralPath "$root\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts" -ErrorAction Ignore
        if ($key -and @($key.Property) -match '^(CaskaydiaCove (NF|Nerd Font)|CaskaydiaMono Nerd Font|Cascadia Code NF)\b') { return $true }
    }
    $false
}

# ---------------------------------------------------------------- the prompt

# True in the terminal's session only. The entry script also runs in the listing runspaces and Test-PcPlugin (no
# console host) and in the administrator helper (a pwsh without init.ps1's wake function): neither has a prompt.
function Test-OhMyPoshTerminal {
    $Host.Name -eq 'ConsoleHost' -and (Test-Path function:__PwshCmd_OnWake)
}

# The prompt function: Oh My Posh's own, with two additions.
# - pwshCommander's values as environment variables, for themes ({{ .Env.PWSHCMD_DRIVE }}).
# - A fresh prompt when the folder or the last command changed. In streaming mode Oh My Posh returns its last prompt
#   until its Enter key handler resets the state, which the app's silent cd and typed commands do not go through.
$script:OhMyPoshPrompt = {
    $ok = $?
    $s = $global:OhMyPoshState
    $env:PWSHCMD_DRIVE = if ($PWD.Drive) { $PWD.Drive.Name } else { $null }
    # With nothing selected $selPaths is the item under the cursor, so a 1 would not tell which.
    $count = @($selPaths).Count
    $env:PWSHCMD_SEL_COUNT = if ($count -gt 1) { "$count" } else { $null }
    $env:PWSHCMD_TARGET = if ($target) { "$target" } else { $null }
    $key = "$PWD|$((Microsoft.PowerShell.Core\Get-History -Count 1).Id)"
    if ($key -ne $s.Key) {
        $s.Key = $key
        if ($global:_ompStreamingState) { $global:_ompStreamingState.State = 'NEW' }
    }
    # Oh My Posh reads $? as its first statement, which is this function's by now. It takes the status from this
    # variable instead when it is a bool (made for NVS, which sets it before the prompt and is left alone).
    $own = $global:NVS_ORIGINAL_LASTEXECUTIONSTATUS -isnot [bool]
    if ($own) { $global:NVS_ORIGINAL_LASTEXECUTIONSTATUS = $ok }
    try { & $s.Inner }
    finally { if ($own) { Remove-Variable -Name NVS_ORIGINAL_LASTEXECUTIONSTATUS -Scope Global -ErrorAction Ignore } }
}

# Runs Oh My Posh's init for a theme. Its module imports itself globally, whatever scope this runs in.
function Import-OhMyPosh {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingInvokeExpression', '', Justification = 'How Oh My Posh is started: its init prints the script to run.')]
    param([string]$Exe, [string]$Theme)
    # Its init does nothing while its module is loaded (from $PROFILE, or for another theme).
    if (Get-Module oh-my-posh-core) { Remove-Module oh-my-posh-core -Force }
    & $Exe init pwsh --config $Theme | Invoke-Expression
    if (-not (Get-Module oh-my-posh-core)) { throw "Oh My Posh did not start ($Exe)." }
}

# Starts the prompt in this session. Nothing happens when it already runs with this theme file, unchanged.
function Start-OhMyPosh([string]$Theme) {
    $exe = Find-OhMyPosh
    if (-not $exe) { throw 'Oh My Posh is not installed. Run "Oh My Posh prompt…" from the command palette (Ctrl+Shift+P) to install it.' }
    $file = Resolve-OhMyPoshTheme $Theme
    $stamp = "$exe|$file|$([IO.File]::GetLastWriteTimeUtc($file).Ticks)"
    if ($global:OhMyPoshState -and $global:OhMyPoshState.Stamp -eq $stamp -and (Get-Module oh-my-posh-core)) { return }

    Stop-OhMyPosh
    # Its init script and prompt may call it by name.
    $dir = [IO.Path]::GetDirectoryName($exe)
    if (@($env:PATH -split ';' | ForEach-Object { $_.TrimEnd('\') }) -notcontains $dir) { $env:PATH = "$($env:PATH.TrimEnd(';'));$dir" }

    # Without a module $PROFILE loaded: the prompt to go back to.
    if (Get-Module oh-my-posh-core) { Remove-Module oh-my-posh-core -Force }
    $previous = (Get-Item function:prompt -ErrorAction Ignore).ScriptBlock
    $exitCode = $global:LASTEXITCODE
    $noStreaming = $false
    Import-OhMyPosh $exe $file
    # A version that can stream but keeps its state elsewhere would show old prompts: start it without streaming.
    $state = $global:_ompStreamingState
    $canStream = (Get-Module oh-my-posh-core).ExportedFunctions.ContainsKey('Enable-PoshStreaming')
    if ($canStream -and -not ($state -is [hashtable] -and $state.ContainsKey('State')) -and -not (Test-Path Env:POSH_DISABLE_STREAMING)) {
        $env:POSH_DISABLE_STREAMING = '1'
        $noStreaming = $true
        Import-OhMyPosh $exe $file
    }
    $global:LASTEXITCODE = $exitCode
    $global:OhMyPoshState = @{
        Stamp       = $stamp
        Key         = ''
        Inner       = (Get-Item function:prompt).ScriptBlock
        Previous    = $previous
        NoStreaming = $noStreaming
    }
    Set-Item -LiteralPath function:global:prompt -Value $script:OhMyPoshPrompt
}

# Ends the prompt in this session and puts the one before it back, unless the user has set another since.
function Stop-OhMyPosh {
    $s = $global:OhMyPoshState
    if (-not $s) { return }
    # The scriptblock, not the function: that object changes with the function.
    $current = (Get-Item function:prompt -ErrorAction Ignore).ScriptBlock
    $ours = "$current" -eq "$script:OhMyPoshPrompt"
    if (Get-Module oh-my-posh-core) { Remove-Module oh-my-posh-core -Force }
    # Removing the module changes the prompt too, so it is set in both cases.
    $back = if ($current -and -not $ours) { $current } else { $s.Previous }
    if ($back) { Set-Item -LiteralPath function:global:prompt -Value $back }
    if ($s.NoStreaming) { $env:POSH_DISABLE_STREAMING = $null }
    $env:PWSHCMD_DRIVE = $null
    $env:PWSHCMD_SEL_COUNT = $null
    $env:PWSHCMD_TARGET = $null
    Remove-Variable -Name OhMyPoshState -Scope Global -ErrorAction Ignore
}

<#
.SYNOPSIS
Turns the Oh My Posh prompt on, in this session and in new ones. Without -Theme: the pwshCommander theme.
.EXAMPLE
Enable-OhMyPosh -Theme ~\my.omp.json
#>
function Enable-OhMyPosh {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$Theme)
    if (-not (Test-OhMyPoshTerminal)) { throw 'Enable-OhMyPosh works in the terminal only.' }
    $full = if ($Theme) { Resolve-OhMyPoshTheme $Theme } else { '' }
    Start-OhMyPosh $full
    Save-OhMyPoshSetting $true $full
    if (-not (Test-OhMyPoshFont)) {
        Write-Host "Prompt icons need a Nerd Font. If you see boxes: $script:OhMyPoshFontLine" -ForegroundColor Yellow
    }
}

<#
.SYNOPSIS
Turns the Oh My Posh prompt off, in this session and in new ones, and puts the prompt before it back.
#>
function Disable-OhMyPosh {
    [CmdletBinding()]
    param()
    Save-OhMyPoshSetting $false (Get-OhMyPoshSetting).Theme
    Stop-OhMyPosh
}

<#
.SYNOPSIS
Opens the prompt's theme to edit: your theme file, or a copy of the pwshCommander theme made next to your keys.ps1,
which the prompt then uses. Run Enable-OhMyPosh -Theme <file> or "Reload plugins" to see changes. -NoOpen only makes
the copy.
#>
function Edit-OhMyPoshTheme {
    [CmdletBinding()]
    param([switch]$NoOpen)
    $setting = Get-OhMyPoshSetting
    $file = $setting.Theme
    if (-not $file -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
        $file = Join-Path (Get-OhMyPoshFolder) 'pwshCommander.omp.json'
        if (-not (Test-Path -LiteralPath $file)) {
            $null = [IO.Directory]::CreateDirectory((Get-OhMyPoshFolder))
            Copy-Item -LiteralPath $script:OhMyPoshShippedTheme -Destination $file -ErrorAction Stop
        }
        Save-OhMyPoshSetting $setting.Enabled $file
        if ($setting.Enabled) { Start-OhMyPosh $file }
    }
    Write-Host "Theme: $file. Run `"Reload plugins`" (command palette) after saving it."
    if ($NoOpen) { return }
    # No program for .json files: Notepad.
    try { Invoke-Item -LiteralPath $file -ErrorAction Stop } catch { notepad.exe $file }
}

# ---------------------------------------------------------------- dialog

# The command the dialog types: the install when Oh My Posh is missing, the prompt, the font when asked for.
function Get-OhMyPoshCommand($Values) {
    $theme = ''
    if ($Values.Theme -eq 'Theme file') {
        $theme = "$($Values.File)".Trim().Trim('"')
        if (-not $theme) { throw 'Choose a theme file.' }
        if (-not [IO.Path]::IsPathFullyQualified($theme)) { throw "Give the theme file's full path: $theme" }
        $theme = Resolve-OhMyPoshTheme $theme
    }
    $line = 'Enable-OhMyPosh'
    if ($theme) { $line += " -Theme $([PwshCommander.Bridge.Engine]::Quote($theme))" }
    # The font only when the prompt started: && needs it to succeed.
    if ($Values.Font) { $line += " && $script:OhMyPoshFontLine" }
    if (-not (Find-OhMyPosh)) { $line = "$script:OhMyPoshInstallLine; $line" }
    $line
}

<#
.SYNOPSIS
Asks which theme the Oh My Posh prompt uses and types Enable-OhMyPosh on OK. When Oh My Posh is not installed, it
asks to install it with winget: the preview shows the line that is typed.
#>
function Show-OhMyPoshDialog {
    $installed = [bool](Find-OhMyPosh)
    if (-not $installed -and -not (Get-Command winget -CommandType Application -ErrorAction Ignore)) {
        throw 'Oh My Posh is not installed, and winget was not found. See https://ohmyposh.dev/docs/installation/windows'
    }
    $theme = (Get-OhMyPoshSetting).Theme
    $fields = @(
        @{ Name = 'Theme'; Label = '&Theme'; Type = 'Choice'; Options = @('pwshCommander', 'Theme file'); Default = $(if ($theme) { 'Theme file' } else { 'pwshCommander' }) }
        @{ Name = 'File'; Label = 'Theme &file (.omp.json, .yaml, .toml)'; Type = 'Path'; Default = $theme }
        if (-not (Test-OhMyPoshFont)) { @{ Name = 'Font'; Label = 'Install the &Nerd Font CaskaydiaCove, for the icons'; Type = 'Bool'; Default = $true } }
    )
    $title = if ($installed) { 'Oh My Posh prompt' } else { 'Oh My Posh is not installed. Install it?' }
    Show-PcDialog -Title $title -OkLabel $(if ($installed) { 'Turn on' } else { 'Install' }) -Items @() -Fields $fields -Preview {
        param($Values)
        [pscustomobject]@{ 'Typed in the terminal' = Get-OhMyPoshCommand $Values; PcState = 'changed' }
    } -Command {
        param($Values)
        Get-OhMyPoshCommand $Values
    }
}

# ---------------------------------------------------------------- commands, start

Add-PcCommand ohmyposh { Show-OhMyPoshDialog } -Title 'Oh My Posh prompt…' -Silent
Add-PcCommand ohmyposh-off { Disable-OhMyPosh } -Title 'Turn off the Oh My Posh prompt'
Add-PcCommand ohmyposh-edit { Edit-OhMyPoshTheme } -Title 'Edit the Oh My Posh theme'

# The prompt has to be there before the first one is drawn, so a process starts while the plugin loads, but only for
# users who turned it on. After "Reload plugins" this also follows a setting another tab changed. A session without
# a keys.ps1 path (tests) does not read the user's setting.
if ((Test-OhMyPoshTerminal) -and $env:PWSHCMD_KEYS) {
    $errorCount = $Error.Count
    try {
        $setting = Get-OhMyPoshSetting
        if ($setting.Enabled) { Start-OhMyPosh $setting.Theme } else { Stop-OhMyPosh }
    }
    catch { Write-Host "Oh My Posh prompt: $($_.Exception.Message)" -ForegroundColor Yellow }
    # The plugin loader reports every error a statement leaves in $Error, also a caught one: said once is enough.
    while ($Error.Count -gt $errorCount) { $Error.RemoveAt(0) }
}
