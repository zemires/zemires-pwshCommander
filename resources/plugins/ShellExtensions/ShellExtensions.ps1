# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# ShellExtensions: open the selection in other programs. Script only, shipped and on by default
# (Settings → Plugins turns it off).
#   Ctrl+T  terminalHere  a new terminal window in the selected folders
#   Ctrl+E  explorerHere  Windows Explorer on the selected folders (a file: its folder, with the file selected)
#           vscodeHere    Visual Studio Code on the selected files and folders, only when VS Code is installed
# The functions work in the terminal too: Open-InTerminal, Open-InExplorer, Open-InVSCode [-Path <paths>]
# (no path: the active panel's folder in the app, else the current folder).

# Items on disk for the paths, or the panel's folder ($source) when none is given or none exists.
function Get-ShellItem([string[]]$Path) {
    $items = @(foreach ($p in $Path) {
        if (-not $p) { continue }
        $i = Get-Item -LiteralPath $p -Force -ErrorAction Ignore
        if ($i -is [System.IO.FileSystemInfo]) { $i }
    })
    if (-not $items) {
        # The panel's folder; when it is not on disk (no app, another provider), the current file-system folder.
        $items = @(foreach ($here in $source, (Get-Location -PSProvider FileSystem).ProviderPath) {
            $d = if ($here) { Get-Item -LiteralPath $here -Force -ErrorAction Ignore }
            if ($d -is [System.IO.DirectoryInfo]) { $d; break }
        })
    }
    $items
}

# The folders of the items (a file's own folder), each once.
function Get-ShellFolder([string[]]$Path) {
    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($i in Get-ShellItem $Path) {
        $d = if ($i -is [System.IO.DirectoryInfo]) { $i.FullName } else { $i.DirectoryName }
        if ($seen.Add($d)) { $d }
    }
}

# Code.exe of Visual Studio Code (or Insiders): from `code` on PATH, else the usual install folders.
function Get-VSCodePath {
    $candidates = @(
        foreach ($cmd in 'code.cmd', 'code-insiders.cmd') {
            $c = Get-Command $cmd -CommandType Application -ErrorAction Ignore | Select-Object -First 1
            # <install>\bin\code.cmd → <install>\Code.exe (Insiders: "Code - Insiders.exe")
            if ($c) { Join-Path (Split-Path (Split-Path $c.Source)) ($cmd -eq 'code.cmd' ? 'Code.exe' : 'Code - Insiders.exe') }
        }
        # The user installer, then the system installer.
        foreach ($root in "$env:LOCALAPPDATA\Programs", $env:ProgramFiles, ${env:ProgramFiles(x86)}) {
            if ($root -and $root -ne '\Programs') { Join-Path $root 'Microsoft VS Code\Code.exe'; Join-Path $root 'Microsoft VS Code Insiders\Code - Insiders.exe' }
        }
    )
    $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

# A command-line argument that survives the Windows argument parser: quoted, trailing backslashes doubled.
function ConvertTo-ShellArgument([string]$Value) { '"' + ($Value -replace '(\\+)$', '$1$1') + '"' }

function Open-InTerminal([string[]]$Path) {
    # Windows Terminal (its default profile) if installed, else this pwsh in a console window of its own.
    # -WorkingDirectory takes wildcards: [ ] in a folder name are escaped.
    $wt = Get-Command wt.exe -ErrorAction Ignore
    foreach ($d in Get-ShellFolder $Path) {
        $wd = [WildcardPattern]::Escape($d)
        if ($wt) { Start-Process wt.exe '-w new -d .' -WorkingDirectory $wd } else { Start-Process (Get-Process -Id $PID).Path -WorkingDirectory $wd }
    }
}

function Open-InExplorer([string[]]$Path) {
    foreach ($i in Get-ShellItem $Path) {
        if ($i -is [System.IO.DirectoryInfo]) { Invoke-Item -LiteralPath $i.FullName }
        else { Start-Process explorer.exe ('/select,' + (ConvertTo-ShellArgument $i.FullName)) }
    }
}

function Open-InVSCode([string[]]$Path) {
    $code = Get-VSCodePath
    if (-not $code) { throw 'Visual Studio Code is not installed (no Code.exe found).' }
    $items = @(Get-ShellItem $Path)
    # Electron attaches to its parent's console on Windows, so VS Code's log lines would land in this terminal:
    # ELECTRON_NO_ATTACH_CONSOLE keeps it off (VS Code's own `code` launcher sets it too).
    if ($items) {
        Start-Process $code -ArgumentList (($items | ForEach-Object { ConvertTo-ShellArgument $_.FullName }) -join ' ') `
            -Environment @{ ELECTRON_NO_ATTACH_CONSOLE = '1' }
    }
}

# ---------------------------------------------------------------- commands, keys, menu
# The selected items (or the item under the cursor), else the panel's own folder.
Add-PcCommand terminalHere -Title 'Open in new terminal window' -Provider FileSystem { Open-InTerminal $selPaths }
Add-PcCommand explorerHere -Title 'Open in Windows Explorer' -Provider FileSystem { Open-InExplorer $selPaths }
Set-PcKey Ctrl+T terminalHere
Set-PcKey Ctrl+E explorerHere
Add-PcMenuItem 'Open in new terminal' -Directory -Provider FileSystem terminalHere -After 'Calculate size'
Add-PcMenuItem 'Open in Windows Explorer' -Directory -Provider FileSystem explorerHere -After 'Open in new terminal'

# Only when VS Code is installed (checked at each load: Reload plugins after installing it).
if (Get-VSCodePath) {
    Add-PcCommand vscodeHere -Title 'Open in Visual Studio Code' -Provider FileSystem { Open-InVSCode $selPaths }
    Add-PcMenuItem 'Open in VS Code' -Provider FileSystem vscodeHere -After 'Open in Windows Explorer'
}
