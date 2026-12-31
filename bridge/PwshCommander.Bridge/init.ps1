# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# pwshCommander session bootstrap.
# Started by the app as:  pwsh -NoLogo -NoExit -Command ". '<this file>'"
# It is DOT-SOURCED at global scope on purpose: every function and scriptblock below binds to the
# user's global session state, so code run on behalf of the UI sees the user's variables, and
# $ExecutionContext here is the global one.

if (-not $env:PWSHCMD_PIPE) { return }

# The terminal is UTF-8 (xterm.js); without this, prompt glyphs (oh-my-posh, starship) arrive as '?'.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Import-Module PSReadLine -ErrorAction SilentlyContinue
# Also registers the bridge's providers: Network (Network:\ → computers → shares → \\server\share).
Import-Module (Join-Path $PSScriptRoot 'PwshCommander.Bridge.dll')

[PwshCommander.Bridge.Engine]::Connect(
    $env:PWSHCMD_PIPE,
    $ExecutionContext.SessionState,
    (Get-Location).Path,
    $PSVersionTable.PSVersion.ToString())

# One line of app information at the top of each terminal (pwsh's own logo is off: -NoLogo).
Microsoft.PowerShell.Utility\Write-Host ("{0}pwshCommander{1}{2} {3}· by zemires · PowerShell {4}{5}" -f
    $PSStyle.Foreground.FromRgb(0x00b6f1), $PSStyle.Reset,
    $(if ($env:PWSHCMD_VERSION) { " $env:PWSHCMD_VERSION" }),
    $PSStyle.Foreground.BrightBlack, $PSVersionTable.PSVersion, $PSStyle.Reset)

# Progress bars of commands go to the app (bottom right) instead of the terminal.
$__pcProgress = [PwshCommander.Bridge.Progress]::Install($Host)
if ($__pcProgress -ne 'ok') { Write-Warning "pwshCommander: progress stays in the terminal ($__pcProgress)." }
Remove-Variable __pcProgress

# cd typed in the terminal → the active panel follows.
$ExecutionContext.InvokeCommand.LocationChangedAction = {
    param($origin, $e)
    [PwshCommander.Bridge.Engine]::OnLocation($e.NewPath.Path, $e.NewPath.Provider.Name)
}

# Track when PSReadLine owns the console. Same body as PSReadLine's own PSConsoleHostReadLine,
# wrapped with enter/exit notifications.
function global:PSConsoleHostReadLine {
    $lastRunStatus = $?
    Microsoft.PowerShell.Core\Set-StrictMode -Off
    # Jobs started by the last command (Start-PcJob, Start-ThreadJob, &) show up in the jobs dropdown.
    try { [PwshCommander.Bridge.Jobs]::Sync(@(Microsoft.PowerShell.Core\Get-Job)) } catch { }
    # The last history entry tells whether a command ran; with $global:Error it gives the agent the last error.
    $lastHistory = Microsoft.PowerShell.Core\Get-History -Count 1
    [PwshCommander.Bridge.Engine]::EnterReadLine($lastRunStatus, $ExecutionContext.SessionState.Path.CurrentLocation.Path, $global:Error, $lastHistory, $global:LASTEXITCODE)
    $line = ''
    try {
        $line = [Microsoft.PowerShell.PSConsoleReadLine]::ReadLine($host.Runspace, $ExecutionContext, $lastRunStatus)
    }
    finally {
        [PwshCommander.Bridge.Engine]::ExitReadLine($(if ($global:Error.Count) { $global:Error[0] }), $line)
    }
    $line
}

# Runs on the pipeline thread when the bridge injects the wake chord.
# Silent requests are dot-sourced into this function's scope, so its own variables carry the __PwshCmd_ prefix (a
# script that sets $r or $line must not change which request is answered), and the reply uses the id read before the
# script. Not __pc: $__pcLoadKeys, dot-sourced here by a reload, removes this scope's __pc* variables when it ends.
function global:__PwshCmd_OnWake {
    [PwshCommander.Bridge.Engine]::BeginWake()
    $__PwshCmd_NeedsRedraw = $false
    while ($null -ne ($__PwshCmd_Req = [PwshCommander.Bridge.Engine]::Dequeue())) {
        $__PwshCmd_ReqId = $__PwshCmd_Req.Id
        $__PwshCmd_Entered = $false
        if ($__PwshCmd_Req.Dir) {
            # The folder the action was started in; without it nothing runs.
            try {
                $__PwshCmd_Entered = __PwshCmd_Enter $__PwshCmd_Req.Dir
            }
            catch {
                [PwshCommander.Bridge.Engine]::Reply($__PwshCmd_ReqId, $_.Exception)
                continue
            }
        }
        if ($__PwshCmd_Req.Kind -eq 'typed') {
            $__PwshCmd_Line = $null; $__PwshCmd_Cursor = 0
            [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$__PwshCmd_Line, [ref]$__PwshCmd_Cursor)
            [PwshCommander.Bridge.Engine]::SaveBuffer($__PwshCmd_Line, $__PwshCmd_Cursor)
            try {
                [Microsoft.PowerShell.PSConsoleReadLine]::RevertLine()
            }
            catch {
                # The prompt row lies below the buffer: the terminal got shorter, or a silent request drained in this
                # wake has not redrawn yet. Draw the prompt on the cursor's row, which fixes the row, and clear again.
                if (-not (__PwshCmd_RowOutOfRange $_)) { throw }
                __PwshCmd_Redraw
                [Microsoft.PowerShell.PSConsoleReadLine]::RevertLine()
            }
            # The prompt above the command names the folder it runs in.
            if ($__PwshCmd_Entered) { __PwshCmd_Redraw }
            [PwshCommander.Bridge.Engine]::BeginSelection($__PwshCmd_Req)
            [Microsoft.PowerShell.PSConsoleReadLine]::Insert($__PwshCmd_Req.Script)
            # The newest error so far: errors after it belong to this command (access denied → retry as admin).
            [PwshCommander.Bridge.Engine]::MarkTyped($__PwshCmd_ReqId, $(if ($global:Error.Count) { $global:Error[0] }))
            [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
            return
        }
        try {
            [PwshCommander.Bridge.Engine]::BeginSelection($__PwshCmd_Req)
            . ([scriptblock]::Create($__PwshCmd_Req.Script)) | Out-Null
            [PwshCommander.Bridge.Engine]::Reply($__PwshCmd_ReqId, $true, $null, $null)
        }
        catch {
            [PwshCommander.Bridge.Engine]::Reply($__PwshCmd_ReqId, $_.Exception)
        }
        finally {
            [PwshCommander.Bridge.Engine]::EndSelection()
        }
        $__PwshCmd_NeedsRedraw = $true
    }
    if ([PwshCommander.Bridge.Engine]::HasSavedBuffer) {
        $__PwshCmd_Cursor = [PwshCommander.Bridge.Engine]::SavedCursor
        [Microsoft.PowerShell.PSConsoleReadLine]::Insert([PwshCommander.Bridge.Engine]::TakeSavedBuffer())
        [Microsoft.PowerShell.PSConsoleReadLine]::SetCursorPosition($__PwshCmd_Cursor)
    }
    if ($__PwshCmd_NeedsRedraw) { __PwshCmd_Redraw }
}

# Goes to a request's folder without telling the app; $true when that changed the location. The error of a missing
# folder is the caller's, so it is kept out of $Error.
function global:__PwshCmd_Enter([string]$Dir) {
    $before = $ExecutionContext.SessionState.Path.CurrentLocation.Path
    # Already there: Set-Location would still add to the history of cd -.
    if ($before -eq $Dir) { return $false }
    [PwshCommander.Bridge.Engine]::Entering($true)
    try {
        Microsoft.PowerShell.Management\Set-Location -LiteralPath $Dir -ErrorAction Stop
    }
    catch {
        if ($global:Error.Count -and [object]::ReferenceEquals($global:Error[0].Exception, $_.Exception)) { $global:Error.RemoveAt(0) }
        throw
    }
    finally {
        [PwshCommander.Bridge.Engine]::Entering($false)
    }
    $before -ne $ExecutionContext.SessionState.Path.CurrentLocation.Path
}

# True when PSReadLine failed because the row it last drew the prompt on lies below the buffer. Such an error is
# handled by the caller, so it is kept out of $Error, which the agent reads for the last error.
function global:__PwshCmd_RowOutOfRange($err) {
    if ($err.Exception -isnot [System.ArgumentOutOfRangeException] -and
        $err.Exception.InnerException -isnot [System.ArgumentOutOfRangeException]) { return $false }
    if ($global:Error.Count -and [object]::ReferenceEquals($global:Error[0].Exception, $err.Exception)) { $global:Error.RemoveAt(0) }
    $true
}

# Redraws the prompt after a silent request (cd). PSReadLine redraws at the row where it last drew the prompt; when
# the terminal got shorter and PSReadLine has not noticed yet, that row lies below the buffer and InvokePrompt
# throws ("…less than the console's buffer size… 'top'"). Then the prompt is drawn again on the cursor's row,
# which the console kept on the same text.
function global:__PwshCmd_Redraw {
    try {
        [Microsoft.PowerShell.PSConsoleReadLine]::InvokePrompt()
        return
    }
    catch {
        if (-not (__PwshCmd_RowOutOfRange $_)) { throw }
    }
    $line = $null; $cursor = 0
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
    $width = [Math]::Max(1, [Console]::BufferWidth)
    # Rows the input before the cursor takes (prompt width unknown: lines and their wraps only).
    $rows = 0
    foreach ($l in $line.Substring(0, [Math]::Min($cursor, $line.Length)).Split("`n")) { $rows += [Math]::Floor($l.Length / $width) + 1 }
    $extra = (Get-PSReadLineOption).ExtraPromptLineCount
    $y = [Math]::Min([Math]::Max(0, [Console]::CursorTop - ($rows - 1) - $extra), [Console]::BufferHeight - 1)
    [Console]::SetCursorPosition(0, $y)
    [Console]::Write("`e[J")
    [Microsoft.PowerShell.PSConsoleReadLine]::InvokePrompt($null, $y)
}

Set-PSReadLineKeyHandler -Chord 'Ctrl+Alt+Shift+F24' -BriefDescription 'pwshCommander' -Description 'pwshCommander bridge wake-up (internal)' -ScriptBlock {
    param($key, $arg)
    __PwshCmd_OnWake
}

# Helpers available to users and to the UI's generated commands (also loaded by the administrator helper).
. (Join-Path $PSScriptRoot 'helpers.ps1')
# Show-PcIntro, the introduction the app types at its first start.
. (Join-Path $PSScriptRoot 'intro.ps1')

# Copy, move, delete, pack or unpack as a background thread job that reports progress (the app's "As job"
# option). Paths are resolved now, against the current location; the job itself sees only absolute paths.
# Existing targets are asked about in the app while the job runs, unless -Force overwrites them.
# Get-Job, Receive-Job and Stop-Job work on it as usual.
function global:Start-PcJob {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateSet('Copy', 'Move', 'Recycle', 'Delete', 'Pack', 'Unpack', 'Extract', 'Sync')][string]$Operation,
        [Parameter(Position = 1)][Alias('FullName', 'PSPath')][string[]]$LiteralPath,
        [Parameter(Position = 2)][string]$Destination,
        [switch]$Force,
        # Unpack: each archive into a subfolder of its own name (Expand-PcArchive -Subfolder).
        [switch]$Subfolder,
        # Sync: Compare-PcFolder's items (their Action says what to do), and whether deletions run.
        [object[]]$InputObject,
        [switch]$Delete
    )
    if ($Operation -eq 'Sync') {
        # Sync-PcFolder in the job, with the items themselves (a thread job shares this process).
        $items = @($InputObject | Where-Object { $_ })
        if ($items.Count -eq 0) { throw 'Sync needs the items to synchronize (-InputObject, from Compare-PcFolder).' }
        $name = "Sync $($items.Count) items"
        $policy = [PwshCommander.Bridge.OverwritePolicy]::new([bool]$Force, $name)
        $module = (Get-Module PwshCommander.Bridge).Path
        Start-ThreadJob -Name $name -ArgumentList $items, $module, $policy, $Delete.IsPresent -ScriptBlock {
            param([object[]]$Items, [string]$Module, $Policy, [bool]$Delete)
            $ProgressPreference = 'Continue'
            Import-Module $Module
            Sync-PcFolder -InputObject $Items -Policy $Policy -Delete:$Delete
        }
        return
    }
    if (-not $LiteralPath) { throw "$Operation needs the paths to work on (-LiteralPath)." }
    # Copy and Move (Copy-PcItem, Move-PcItem), Pack (Compress-PcArchive into the zip $Destination), Unpack
    # (Expand-PcArchive of zip files into the folder $Destination) and Extract (Copy-PcArchiveItem of entries
    # out of an archive) run the bridge's cmdlets, which report their own progress. They share one overwrite
    # policy with the job (its name shows in the question; "Overwrite all" lasts for the job). Paths may point
    # into archives, which Convert-Path cannot resolve.
    if ($Operation -notin 'Recycle', 'Delete') {
        if (-not $Destination) { throw "$Operation needs a destination." }
        # A path of a content store's provider (API 1.2) stays a PowerShell path (drive:\path), made absolute.
        $resolve = {
            param($p)
            $prov = $null; $drv = $null
            $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p, [ref]$prov, [ref]$drv)
            if ($prov -and [PwshCommander.Bridge.PcContentStores]::TryGet($prov.Name, [ref]$null) -and $drv) { $drv.Name + ':\' + $full.TrimStart('\') } else { $full }
        }
        $paths = @(foreach ($p in $LiteralPath) { & $resolve $p })
        $Destination = & $resolve $Destination
        $what = if ($paths.Count -eq 1) { Split-Path -Leaf $paths[0] } else { "$($paths.Count) items" }
        $name = "$Operation $what → $Destination"
        $policy = [PwshCommander.Bridge.OverwritePolicy]::new([bool]$Force, $name)
        $module = (Get-Module PwshCommander.Bridge).Path
        $storeModules = @([PwshCommander.Bridge.PcContentStores]::ModulePaths)
        Start-ThreadJob -Name $name -ArgumentList $Operation, $paths, $Destination, $module, $policy, $storeModules, $Subfolder.IsPresent -ScriptBlock {
            param([string]$Operation, [string[]]$Paths, [string]$Destination, [string]$Module, $Policy, [string[]]$StoreModules, [bool]$Subfolder)
            $ProgressPreference = 'Continue'
            # The assembly is already loaded in this process; importing only makes its cmdlets visible here.
            Import-Module $Module
            # The providers of content stores (Mem:, Az:), so their paths resolve in this runspace.
            foreach ($m in $StoreModules) { Import-Module -Name $m -Global -ErrorAction SilentlyContinue }
            switch ($Operation) {
                'Copy' { Copy-PcItem -LiteralPath $Paths -Destination $Destination -Policy $Policy }
                'Move' { Move-PcItem -LiteralPath $Paths -Destination $Destination -Policy $Policy }
                'Pack' { Compress-PcArchive -LiteralPath $Paths -DestinationPath $Destination -Policy $Policy }
                'Unpack' { Expand-PcArchive -LiteralPath $Paths -DestinationPath $Destination -Subfolder:$Subfolder -Policy $Policy }
                'Extract' { Copy-PcArchiveItem -LiteralPath $Paths -Destination $Destination -Policy $Policy }
            }
        }
        return
    }
    $paths = @(foreach ($p in $LiteralPath) { Convert-Path -LiteralPath $p })
    $what = if ($paths.Count -eq 1) { Split-Path -Leaf $paths[0] } else { "$($paths.Count) items" }

    Start-ThreadJob -Name "$Operation $what" -ArgumentList $Operation, $paths -ScriptBlock {
        param([string]$Operation, [string[]]$Paths)
        $ProgressPreference = 'Continue'
        $st = @{ Done = 0L; Total = $Paths.Count; Next = 0L; Watch = [Diagnostics.Stopwatch]::StartNew() }

        # Throttled to 4 updates a second; the app polls the job's progress stream.
        function Report([string]$current, [switch]$Force) {
            $now = $st.Watch.ElapsedMilliseconds
            if (-not $Force -and $now -lt $st.Next) { return }
            $st.Next = $now + 250
            $pct = if ($st.Total -gt 0) { [int][Math]::Min(100, 100 * $st.Done / $st.Total) } else { 0 }
            Write-Progress -Activity $Operation -Status "$($st.Done) of $($st.Total) items" -CurrentOperation $current -PercentComplete $pct
        }

        if ($Operation -eq 'Recycle') { Add-Type -AssemblyName Microsoft.VisualBasic }

        foreach ($src in $Paths) {
            try {
                $w = @{ Src = $src }
                Report (Split-Path -Leaf $src)
                switch ($Operation) {
                    'Delete' { Remove-Item -LiteralPath $w.Src -Recurse -Force -ErrorAction Stop; $st.Done++ }
                    'Recycle' {
                        if (Test-Path -LiteralPath $w.Src -PathType Container) {
                            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($w.Src, 'OnlyErrorDialogs', 'SendToRecycleBin')
                        } else {
                            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($w.Src, 'OnlyErrorDialogs', 'SendToRecycleBin')
                        }
                        $st.Done++
                    }
                }
            }
            catch { Write-Error -ErrorRecord $_ }
        }
        Report '' -Force
        Write-Progress -Activity $Operation -Completed
    }
}

<#
.SYNOPSIS
Opens a file in the editor (F4 on drives like SFTP:). A file that is not on disk is downloaded first; every save goes back
to where it came from, and when the file changed there meanwhile you are asked.
.DESCRIPTION
The editor is the one of the app's settings; -Editor names another ({path} is the file). -Wait: the editor's command
returns when editing ends (vim, code --wait), so the local copy is removed then. Without it the copy is watched until
this terminal tab closes.
.EXAMPLE
Edit-PcItem SFTP:\web01\etc\hosts
.EXAMPLE
Edit-PcItem SFTP:\web01\etc\hosts -Editor 'code --wait {path}' -Wait
#>
function global:Edit-PcItem {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][Alias('PSPath')][string]$LiteralPath,
        [string]$Editor,
        [switch]$Wait
    )
    $edit = $null
    # A task's result; Start-Sleep, unlike a blocking call, lets Ctrl+C through.
    $send = {
        $task = $edit.Send()
        while (-not $task.IsCompleted) { Microsoft.PowerShell.Utility\Start-Sleep -Milliseconds 50 }
        $task.GetAwaiter().GetResult()
    }
    try {
        $provider = $null; $drive = $null
        $path = $PSCmdlet.SessionState.Path.GetUnresolvedProviderPathFromPSPath($LiteralPath, [ref]$provider, [ref]$drive)
        if (-not $Editor) {
            $set = [PwshCommander.Bridge.RemoteEdit]::Editor($__pcKeysPath)
            $Editor = $set.Item1
            if (-not $PSBoundParameters.ContainsKey('Wait')) { $Wait = $set.Item2 }
        }
        if ($provider.Name -ne 'FileSystem') {
            $inside = $path.Replace('/', '\').Trim('\')
            $root = if ($drive) { "$($drive.Root)".Replace('/', '\').Trim('\') } else { '' }
            if ($root -and $inside.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) { $inside = $inside.Substring($root.Length + 1) }
            $shown = if ($drive) { "$($drive.Name):\$inside" } else { "$($provider.Name)::$path" }
            $edit = [PwshCommander.Bridge.RemoteEdit]::Open($provider.Name, $path, $shown)
            if ($edit.Outdated()) {
                $done = $false
                try {
                    $edit.Fetching()
                    Copy-PcItem -LiteralPath $LiteralPath -Destination $edit.Local -Force -ErrorAction Stop
                    $edit.Fetched()
                    $done = $true
                }
                finally { if (-not $done) { $edit.Close() } }
            }
            else {
                # Changes that could not be sent before.
                $failed = & $send
                if ($failed) { Write-Warning "$shown was not saved: $failed" }
            }
            $path = $edit.Local
        }
        # Not in a pipeline: an editor in the terminal needs the terminal itself.
        & ([scriptblock]::Create([PwshCommander.Bridge.RemoteEdit]::Command($Editor, $path)))
        if ($edit -and $Wait) {
            $failed = & $send
            if ($failed) { throw [IO.IOException]::new("$shown was not saved: $failed") }
            $edit.Close()
        }
    }
    catch { $PSCmdlet.WriteError([Management.Automation.ErrorRecord]::new($_.Exception.GetBaseException(), 'PcEditItem', 'WriteError', $LiteralPath)) }
}

# ---------------------------------------------------------------- key mappings, context menu and plugins
# The DSL keys.ps1 and plugins call (Set-PcKey, Add-PcCommand…) and the statement-by-statement loader.
. (Join-Path $PSScriptRoot 'dsl.ps1')
. (Join-Path $PSScriptRoot 'plugins.ps1')

$global:__pcDefaultKeysPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\keys.ps1'))
# The explain viewer's describers (#174): the shipped instructions of the built-in ones, and the user's Markdown ones.
$global:__pcShippedDescribersPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\agent\describers'))
# The user's folder (%APPDATA%\pwshCommander\describers, from the app; empty = none).
$global:__pcDescribersPath = $env:PWSHCMD_DESCRIBERS
$global:__pcKeysPath = $env:PWSHCMD_KEYS
# Plugin folders: the shipped one next to the bridge folder (resources\plugins), the user's
# (%APPDATA%\pwshCommander\plugins, from the app), and the names config.json's disabledPlugins turns off.
$global:__pcShippedPluginsPath = if ($env:PWSHCMD_SHIPPED_PLUGINS) { $env:PWSHCMD_SHIPPED_PLUGINS } else { [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\plugins')) }
$global:__pcPluginsPath = $env:PWSHCMD_PLUGINS
$global:__pcDisabledPlugins = @($env:PWSHCMD_DISABLED_PLUGINS -split '\|' | Where-Object { $_ })

function global:__pcPublishKeys {
    $data = @{
        defaultPath = $__pcDefaultKeysPath
        path     = $__pcKeysPath
        keys     = @($__pcKeys.keys)
        commands = @($__pcKeys.commands)
        menu     = @($__pcKeys.menu)
        toolbar  = @($__pcKeys.toolbar)
        hotlist  = @($__pcKeys.hotlist)
        colors   = @($__pcKeys.colors)
        errors  = @($__pcKeys.errors)
        # Their exceptions' types, for the app's log, which takes no messages ('': a mistake the DSL found).
        errorTypes = @(foreach ($e in $__pcKeys.errors) { [string]$__pcKeys.types[$e] })
    }
    [PwshCommander.Bridge.Engine]::SendKeys((ConvertTo-Json $data -Depth 5 -Compress))
}

<#
.SYNOPSIS
Adds a file colour rule to your keys.ps1 and reloads the key mappings: the line it appends is the Set-PcColor of
the same arguments (Add-PcColorRule '*.log' -Color orange -Dim → Set-PcColor '*.log' -Color 'orange' -Dim). Edit
or remove it there later ("Edit key mappings" in the palette).
#>
function global:Add-PcColorRule {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][string[]]$Pattern,
        [string]$Color,
        [switch]$Bold,
        [switch]$Italic,
        [switch]$Dim,
        [switch]$Strike,
        [switch]$Directory,
        [switch]$File
    )
    $r = __pcColorRule @PSBoundParameters
    # $PSCmdlet.WriteError, not Write-Error: only that makes $? false for the caller.
    $fail = { param($m, $c) $PSCmdlet.WriteError([Management.Automation.ErrorRecord]::new([ArgumentException]::new($m), 'AddPcColorRule', $c, $null)) }
    if ($r.Errors.Count) { & $fail ($r.Errors -join ' ') InvalidArgument; return }
    if (-not $__pcKeysPath) { & $fail 'Add-PcColorRule: there is no keys.ps1 of yours to add to.' ObjectNotFound; return }
    $text = if (Test-Path -LiteralPath $__pcKeysPath) { [IO.File]::ReadAllText($__pcKeysPath) } else { '' }
    $lead = if ($text -and -not $text.EndsWith("`n")) { "`r`n" } else { '' }
    [IO.File]::AppendAllText($__pcKeysPath, "$lead$($r.Line)`r`n", [Text.UTF8Encoding]::new($false))
    . $__pcLoadKeys
    Write-Host "Added to ${__pcKeysPath}: $($r.Line)"
}

<#
.SYNOPSIS
Opens the file colour dialog: names (wildcards), files or folders, a colour and text attributes, previewed as the
Set-PcColor line it adds to your keys.ps1 (Add-PcColorRule). The names start as the given items' extensions
(*.ps1), or their names when they have none. The palette's "Colour files and folders…" opens it for the selection.
#>
function global:Show-PcColorDialog {
    param([Parameter(Position = 0)][string[]]$LiteralPath)
    $names = [Collections.Generic.List[string]]::new()
    $dirs = 0
    foreach ($p in @($LiteralPath)) {
        if (-not $p) { continue }
        $leaf = Split-Path -Leaf $p
        $isDir = Test-Path -LiteralPath $p -PathType Container
        if ($isDir) { $dirs++ }
        $ext = [IO.Path]::GetExtension($leaf)
        $n = if (-not $isDir -and $ext -and $ext.Length -lt $leaf.Length) { "*$ext".ToLowerInvariant() } else { $leaf }
        if (-not ($names | Where-Object { $_ -eq $n })) { $names.Add($n) }
    }
    $kind = if ($dirs -and $dirs -eq @($LiteralPath | Where-Object { $_ }).Count) { 'Folders' } elseif ($names.Count) { 'Files' } else { 'Files and folders' }
    Show-PcDialog -Title 'Colour files and folders' -OkLabel 'Add' -Fields @(
        @{ Name = 'Pattern'; Label = '&Names (wildcards, separated by commas; empty: all)'; Type = 'Text'; Default = ($names -join ', ') }
        @{ Name = 'Kind'; Label = '&Apply to'; Type = 'Choice'; Options = @('Files and folders', 'Files', 'Folders'); Default = $kind }
        @{ Name = 'Color'; Label = '&Colour'; Type = 'Choice'; Options = @('none', 'yellow', 'orange', 'red', 'pink', 'purple', 'green', 'blue', 'darkGray', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'white'); Default = 'blue' }
        @{ Name = 'Other'; Label = '&Or #rrggbb'; Type = 'Text'; Default = ''; Inline = $true }
        @{ Name = 'Bold'; Label = '&Bold'; Type = 'Bool'; Default = $false }
        @{ Name = 'Italic'; Label = '&Italic'; Type = 'Bool'; Default = $false; Inline = $true }
        @{ Name = 'Dim'; Label = '&Dim'; Type = 'Bool'; Default = $false; Inline = $true }
        @{ Name = 'Strike'; Label = '&Strike'; Type = 'Bool'; Default = $false; Inline = $true }
    ) -Preview {
        param($Values)
        $r = __pcColorRuleFromValues $Values
        if ($r.Errors.Count) { foreach ($e in $r.Errors) { [pscustomobject]@{ 'Added to keys.ps1' = $e; PcState = 'error' } } }
        else { [pscustomobject]@{ 'Added to keys.ps1' = $r.Line; PcState = 'changed' } }
    } -Command {
        param($Values)
        $r = __pcColorRuleFromValues $Values
        if ($r.Errors.Count) { throw ($r.Errors -join ' ') }
        $r.Command
    }
}

<#
.SYNOPSIS
Opens the dialog that installs the agent skill for writing plugins (Install-PcSkill): the folders of the known agents
with their state, those of the agents found ticked. In the palette and in Settings → Plugins.
#>
function global:Show-PcSkillDialog {
    $found = [PwshCommander.Bridge.GetSkillCmdlet]::FoundAgents()
    Show-PcDialog -Title 'Install plugin skill for AI agents' -OkLabel 'Install' -Fields @(
        @{ Name = 'Claude'; Label = '&Claude Code'; Type = 'Bool'; Default = $found -contains 'Claude' }
        @{ Name = 'Agents'; Label = 'Code&x, Copilot, Gemini CLI'; Type = 'Bool'; Default = $found -contains 'Codex' }
        @{ Name = 'Force'; Label = '&Replace edited copies (the old one goes to the Recycle Bin)'; Type = 'Bool'; Default = $false }
    ) -Preview {
        param($Values)
        $states = @{ NotInstalled = 'not installed'; Current = 'up to date'; Outdated = 'outdated'; Edited = 'edited'; Foreign = 'not ours' }
        foreach ($s in Get-PcSkill) {
            $row = [ordered]@{
                Agents = if ($s.Agents -contains 'Claude') { 'Claude Code' } else { 'Codex, Copilot, Gemini CLI' }
                # Both are <home>\.<agent>\skills.
                Folder = '~\' + ((Split-Path -Parent $s.Path) -split '\\' | Select-Object -Last 2 | Join-String -Separator '\')
                State  = $states[$s.State]
            }
            if ($s.State -in 'Edited', 'Foreign') { $row.PcState = 'warning' }
            [pscustomobject]$row
        }
    } -Command {
        param($Values)
        $agents = @(if ($Values.Claude) { 'Claude' }; if ($Values.Agents) { 'Codex' })
        if (-not $agents) { throw 'Tick at least one.' }
        "Install-PcSkill -Agent $($agents -join ', ')$(if ($Values.Force) { ' -Force' })"
    }
}

# PSReadLine's token colours (escape sequences, e.g. "`e[93m"), so the app highlights code (F3 viewer, agent) in
# the colours the terminal uses. Sent with the key mappings: after $PROFILE and startup.ps1, and on reload.
function global:__pcPublishColors {
    $o = Get-PSReadLineOption -ErrorAction SilentlyContinue
    if (-not $o) { return }
    $colors = @{}
    foreach ($n in 'Command', 'Comment', 'Keyword', 'String', 'Operator', 'Variable', 'Parameter', 'Type', 'Number', 'Member') {
        $v = $o.("${n}Color")
        if ($v -is [string] -and $v) { $colors[$n.ToLowerInvariant()] = $v }
    }
    [PwshCommander.Bridge.Engine]::SendColors((ConvertTo-Json $colors -Compress))
}

# Loads (or reloads: the app's "Reload key mappings" / "Reload plugins") the default keys.ps1, then the
# user's, then the plugins: dot-sourced as `. $__pcLoadKeys`.
# - Statement by statement, so one bad line (a typo, a throw) is reported with its line number and the
#   rest of the file still loads.
# - Reload runs inside the bridge's wake handler (a function scope), so functions and variables the files
#   define are promoted to the global scope, where the key's scriptblocks run. At startup this is the
#   global scope already.
$global:__pcLoadKeys = {
    __pcResetKeys
    # Plugin columns registered from here on replace the current set at Commit (below, also when loading fails).
    [PwshCommander.Bridge.PcColumns]::Begin()
    # Describers too (Register-PcDescriber, plugins' and the user's describers\*.md).
    [PwshCommander.Bridge.PcDescribers]::Begin()
    try {
        foreach ($__pcE in [PwshCommander.Bridge.PcDescribers]::LoadBuiltin($__pcShippedDescribersPath)) { $__pcKeys.errors.Add($__pcE) }
        foreach ($__pcFile in @(
                @{ path = $__pcDefaultKeysPath; leaf = 'keys.ps1 (default)'; required = $true }
                @{ path = $__pcKeysPath; leaf = 'keys.ps1'; required = $false })) {
            $__pcLeaf = $__pcFile.leaf
            if (-not $__pcFile.path) { continue }
            if (-not (Test-Path -LiteralPath $__pcFile.path)) {
                if ($__pcFile.required) { $__pcKeys.errors.Add("$($__pcFile.path) not found; using the built-in keys.") }
            }
            else { . $__pcRunStatements $__pcFile.path $__pcLeaf $true }
        }
        # Then the plugins (shipped, then the user's), which may add keys, commands and menu entries too.
        # The session's other drives (profile, startup.ps1) are not for plugins: the listing pool lacks them. Set
        # before Discover/Publish, which may start loading the plugins into a new listing pool at once.
        [PwshCommander.Bridge.ScriptDriveProvider]::ReserveNames(@(Get-PSDrive | Where-Object { $_.Provider.Name -ne 'PcScript' } | ForEach-Object Name))
        $__pcPlugins = [PwshCommander.Bridge.Plugins]::Discover($__pcShippedPluginsPath, $__pcPluginsPath, @($__pcDisabledPlugins), $env:PWSHCMD_VERSION)
        [PwshCommander.Bridge.Plugins]::Publish($__pcPlugins, $__pcShippedPluginsPath, $__pcPluginsPath, @($__pcDisabledPlugins), $env:PWSHCMD_VERSION)
        __pcImportPlugins $__pcPlugins
        # Plugins may register other drives with the same files (a CLI found now): the pool then loads them again.
        [PwshCommander.Bridge.Plugins]::Imported(@(Get-PSDrive | Where-Object { $_.Provider.Name -eq 'PcScript' } | ForEach-Object { "$($_.Name)|$($_.Description)|$($_.Icon)" }))
        # The user's Markdown describers last, so they win a tie over the plugins'.
        foreach ($__pcE in [PwshCommander.Bridge.PcDescribers]::LoadFolder($__pcDescribersPath, 'user', $null, $true).Errors) { $__pcKeys.errors.Add($__pcE) }
    }
    finally {
        [PwshCommander.Bridge.PcColumns]::Commit()
        [PwshCommander.Bridge.PcDescribers]::Commit()
    }
    Get-Variable -Scope 0 -Name '__pc*' |
        Where-Object Name -notin '__pcKeys', '__pcKeysPath', '__pcDefaultKeysPath', '__pcLoadKeys', '__pcRunStatements', '__pcShippedPluginsPath', '__pcPluginsPath', '__pcDisabledPlugins', '__pcModuleProviders', '__pcShippedDescribersPath', '__pcDescribersPath' |
        Remove-Variable -Scope 0 -ErrorAction SilentlyContinue
    __pcPublishKeys
    __pcPublishColors
}

# User extension point: %APPDATA%\pwshCommander\startup.ps1 is dot-sourced here.
$__pcStartup = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'pwshCommander\startup.ps1'
if (Test-Path -LiteralPath $__pcStartup) { . $__pcStartup }
Remove-Variable __pcStartup -ErrorAction SilentlyContinue

. $__pcLoadKeys

if ($env:PWSHCMD_KEYS_MIGRATED) {
    Write-Host "$($PSStyle.Foreground.Yellow)Your keys.ps1 was a full copy of the old default key mappings. It is saved as $env:PWSHCMD_KEYS_MIGRATED; the defaults now load from the app and keys.ps1 holds only your changes (Edit key mappings).$($PSStyle.Reset)"
}
