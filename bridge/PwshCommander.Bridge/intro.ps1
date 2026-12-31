# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Show-PcIntro: the introduction in the terminal, dot-sourced by init.ps1 (the main session only). The app types it
# once, at the very first start (store/sessions.ts startIntro), and for the `intro` action. Pages are short, because the
# terminal is about 15 rows high at the default window size.

# The chord bound to a UI action now (keys.ps1 and plugins may have changed it): $Default while it still does that,
# else another chord of the action, '' when it has none.
function global:__pcIntroChord([string]$Action, [string]$Default) {
    $bound = [ordered]@{}
    foreach ($k in $__pcKeys.keys) {
        # By index: .remove of a hashtable without that key is its Remove method.
        if ($k['scope']) { continue }
        if ($k['remove']) { $bound.Remove($k['chord']) } else { $bound[$k['chord']] = $k['action'] }
    }
    if ($bound[$Default] -eq $Action) { return $Default }
    foreach ($e in $bound.GetEnumerator()) { if ($e.Value -eq $Action) { return $e.Key } }
    ''
}

# Waits for one of the characters in $Keys (upper case) and returns it; Enter gives '', Esc gives Q. It polls, so that
# Ctrl+C ends the intro: a blocking [Console]::ReadKey would hold it until the next key.
function global:__pcIntroRead([string]$Keys) {
    while ($true) {
        while (-not [Console]::KeyAvailable) { Start-Sleep -Milliseconds 30 }
        $k = [Console]::ReadKey($true)
        if ($k.Key -eq [ConsoleKey]::Escape) { return 'Q' }
        if ($k.Key -eq [ConsoleKey]::Enter) { return '' }
        $c = [string][char]::ToUpperInvariant($k.KeyChar)
        if ($k.KeyChar -and $Keys.Contains($c)) { return $c }
    }
}

<#
.SYNOPSIS
Shows the introduction in the terminal: what pwshCommander does, the main keys and the plugins, then asks for the
colour mode and the Oh My Posh prompt, and says how to set up the agent. The app starts it once, at the first start.
Enter goes on and keeps things as they are, Q or Esc ends it.
#>
function global:Show-PcIntro {
    [CmdletBinding()]
    param()
    Set-StrictMode -Off
    $accent = $PSStyle.Foreground.FromRgb(0x00b6f1)
    $dim = $PSStyle.Foreground.BrightBlack
    $reset = $PSStyle.Reset
    $pages = 6
    # Without a keyboard (redirected input) it prints everything and asks nothing.
    $ask = -not [Console]::IsInputRedirected
    if ($ask) { while ([Console]::KeyAvailable) { $null = [Console]::ReadKey($true) } }

    $head = { param([int]$Page, [string]$Text) Write-Host "`n$accent$($PSStyle.Bold)$Text$reset $dim$Page/$pages$reset`n" }
    # A key in the accent colour, or nothing when the action has no key.
    $key = { param([string]$Action, [string]$Default) $c = __pcIntroChord $Action $Default; if ($c) { "$accent$c$reset" } }
    # True: go on. False: the user left.
    $next = {
        if (-not $ask) { return $true }
        Write-Host "`n${dim}Enter: next   Q: end the introduction$reset" -NoNewline
        $answer = __pcIntroRead 'Q '
        Write-Host
        $answer -ne 'Q'
    }
    $bye = {
        $palette = & $key commandPalette 'Ctrl+Shift+P'
        $or = if ($palette) { ", or `"Introduction`" from the command palette ($palette)" }
        Write-Host "`nTo see this again, run ${accent}Show-PcIntro$reset$or.`n"
    }

    # ---------------------------------------------------------------- features
    & $head 1 'Welcome to pwshCommander'
    Write-Host 'Two file panels above, and a real PowerShell 7 session here below them.'
    Write-Host
    Write-Host "  Actions are commands   Copy, move, delete… are typed here as PowerShell: read"
    Write-Host "                         them, repeat them from the history, change them."
    Write-Host "  Your selection         ${accent}`$sel$reset holds the selected items, or the one under the cursor:"
    Write-Host "                         `$sel | Sort-Object Length"
    Write-Host "                         ${accent}`$selPaths$reset holds their paths, ${accent}`$target$reset the other panel's"
    Write-Host "                         folder:  Copy-Item `$selPaths `$target"
    Write-Host '  More than disks        Archives, registry, certificates and network as folders.'
    Write-Host '  Viewer and search      Images, video, PDF, code and hex; files by name or text.'
    if (-not (& $next)) { & $bye; return }

    # ---------------------------------------------------------------- keys
    & $head 2 'The main keys'
    $rows = foreach ($x in @(
            @('switchPanel', 'Tab', 'other panel'), @('commandPalette', 'F1', 'command palette: every action')
            @('open', 'Enter', 'open'), @('parent', 'Backspace', 'parent folder')
            @('view', 'F3', 'view'), @('edit', 'F4', 'edit')
            @('copy', 'F5', 'copy'), @('move', 'F6', 'move or rename')
            @('mkdir', 'F7', 'new folder'), @('delete', 'F8', 'delete')
            @('toggleSelect', 'Ins', 'select'), @('selectMask', 'Num+', 'select by mask')
            @('find', 'Alt+F7', 'find files'), @('quickFilter', 'Ctrl+S', 'filter the folder')
            @('drivesLeft', 'Alt+F1', 'drives, left panel'), @('drivesRight', 'Alt+F2', 'drives, right panel')
            @('hotlist', 'Ctrl+D', 'favourite folders'), @('focusNext', 'Ctrl+Tab', 'panels and terminal'))) {
        $c = __pcIntroChord $x[0] $x[1]
        if ($c) { , @($c, $x[2]) }
    }
    $rows = @($rows)
    for ($i = 0; $i -lt $rows.Count; $i += 2) {
        $line = "  $accent$($rows[$i][0].PadRight(13))$reset$($rows[$i][1].PadRight(22))"
        if ($i + 1 -lt $rows.Count) { $line += "$accent$($rows[$i + 1][0].PadRight(13))$reset$($rows[$i + 1][1])" }
        Write-Host $line
    }
    Write-Host "`n  Text you type in a panel goes to this command line. Your own keys: `"Edit key mappings`" in the palette."
    if (-not (& $next)) { & $bye; return }

    # ---------------------------------------------------------------- plugins
    & $head 3 'Plugins'
    $loaded = @([PwshCommander.Bridge.Plugins]::Current | Where-Object Status -eq 'ok' | ForEach-Object Name)
    $known = [ordered]@{
        Drives   = [ordered]@{ Azure = 'Azure Blob Storage (Az:)'; S3 = 'Amazon S3 (S3:)'; Containers = 'Docker and Podman (Container:)'; Processes = 'processes (Proc:)'; Services = 'services (Svc:)'; Ports = 'network ports (Ports:)'; CloudDrives = 'OneDrive, Dropbox, Google Drive' }
        Files    = [ordered]@{ Git = 'Git status, diff and commit'; Media = 'convert images and video'; MultiRename = 'multi-rename'; DirSync = 'compare and sync folders'; DiskUsage = 'disk usage'; Checksums = 'checksums' }
        Terminal = [ordered]@{ OhMyPosh = 'Oh My Posh prompt'; ShellExtensions = 'open in Explorer, Windows Terminal, VS Code' }
    }
    $shown = @()
    foreach ($group in $known.Keys) {
        $here = @($known[$group].Keys | Where-Object { $_ -in $loaded })
        $shown += $here
        if ($here.Count) { Write-Host "  $accent$($group.PadRight(10))$reset$(@($here | ForEach-Object { $known[$group][$_] }) -join ', ')" }
    }
    $others = @($loaded | Where-Object { $_ -notin $shown })
    if ($others.Count) { Write-Host "  ${accent}Yours     $reset$($others -join ', ')" }
    if (-not $loaded.Count) { Write-Host '  No plugins are loaded.' }
    $settings = & $key settings 'Ctrl+,'
    Write-Host "`n  Turn them on and off in Settings$(if ($settings) { " ($settings)" }) → Plugins. Your own go in the folder that"
    Write-Host '  "Open plugins folder" in the palette opens.'
    if (-not (& $next)) { & $bye; return }

    # ---------------------------------------------------------------- colour mode
    & $head 4 'Colour mode'
    Write-Host "  ${accent}S$reset  System: as Windows is set"
    Write-Host "  ${accent}L$reset  Light"
    Write-Host "  ${accent}D$reset  Dark"
    Write-Host "`n  The terminal is dark in every mode. Settings → General changes this later."
    if ($ask) {
        Write-Host "`nWhich one? S, L or D ${dim}(Enter: leave it as it is   Q: end)$reset " -NoNewline
        $answer = __pcIntroRead 'SLDQ'
        Write-Host $answer
        if ($answer -eq 'Q') { & $bye; return }
        if ($answer) { [PwshCommander.Bridge.Engine]::SendTheme(@{ S = 'system'; L = 'light'; D = 'dark' }[$answer]) }
    }

    # ---------------------------------------------------------------- Oh My Posh (the shipped plugin's functions)
    & $head 5 'Prompt: Oh My Posh'
    Write-Host '  Oh My Posh draws a prompt with the folder, Git branch, duration and exit code.'
    $install = $false
    if (-not (Get-Command Enable-OhMyPosh -ErrorAction Ignore)) {
        Write-Host '  Its plugin is off: turn on OhMyPosh in Settings → Plugins to use it.'
        if (-not (& $next)) { & $bye; return }
    }
    elseif ((Get-OhMyPoshSetting).Enabled) {
        Write-Host '  It is on. "Turn off the Oh My Posh prompt" in the palette turns it off.'
        if (-not (& $next)) { & $bye; return }
    }
    elseif (($install = -not (Find-OhMyPosh)) -and -not (Get-Command winget -CommandType Application -ErrorAction Ignore)) {
        Write-Host '  It is not installed, and winget was not found to install it:'
        Write-Host '  https://ohmyposh.dev/docs/installation/windows'
        if (-not (& $next)) { & $bye; return }
    }
    else {
        $theme = (Get-OhMyPoshSetting).Theme
        $values = @{ Theme = $(if ($theme) { 'Theme file' } else { 'pwshCommander' }); File = $theme; Font = -not (Test-OhMyPoshFont) }
        $command = try { Get-OhMyPoshCommand $values } catch { Get-OhMyPoshCommand @{ Theme = 'pwshCommander'; Font = $values.Font } }
        if ($install) { Write-Host '  It is not installed yet: Y downloads and installs it with winget.' }
        if ($values.Font) { Write-Host '  Y also installs a Nerd Font, for the icons.' }
        Write-Host "  Y runs:  $accent$command$reset"
        if ($ask) {
            Write-Host "`nTurn it on? Y or N ${dim}(Enter: no   Q: end)$reset " -NoNewline
            $answer = __pcIntroRead 'YNQ'
            Write-Host $answer
            if ($answer -eq 'Q') { & $bye; return }
            if ($answer -eq 'Y') {
                try { . ([scriptblock]::Create($command)) }
                catch { Write-Host "Oh My Posh is not on: $($_.Exception.Message)" -ForegroundColor Yellow }
            }
            else { Write-Host '  Later: "Oh My Posh prompt…" in the palette.' }
        }
    }

    # ---------------------------------------------------------------- agent
    & $head 6 'The agent'
    Write-Host '  An AI chat next to the terminal that knows your folder, selection and last error.'
    Write-Host '  It shows every change as a command first and runs it only when you approve.'
    Write-Host
    Write-Host '  It needs a model of your choice:'
    Write-Host "    1. Open Settings$(if ($settings) { " ($settings)" }) → Agent."
    Write-Host '    2. Add a provider: OpenAI, Azure OpenAI, Anthropic, Ollama (local), any'
    Write-Host '       OpenAI-compatible endpoint, or sign in with GitHub Copilot.'
    Write-Host '    3. Enter its API key (stored encrypted) and choose a model.'
    $toggle = & $key toggleAgent 'Ctrl+Shift+A'
    $explain = & $key agentExplainError 'Ctrl+Shift+E'
    $keys = @(if ($toggle) { "$toggle opens the agent" }; if ($explain) { "$explain explains the last error" })
    if ($keys.Count) { Write-Host "`n  $($keys -join ', ')." }
    & $bye
}
