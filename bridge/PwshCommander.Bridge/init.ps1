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
Import-Module (Join-Path $PSScriptRoot 'PwshCommander.Bridge.dll')

[PwshCommander.Bridge.Engine]::Connect(
    $env:PWSHCMD_PIPE,
    $ExecutionContext.SessionState,
    (Get-Location).Path,
    $PSVersionTable.PSVersion.ToString())

# Progress bars of commands go to the app (bottom right) instead of the terminal.
$__pcProgress = [PwshCommander.Bridge.Progress]::Install($Host)
if ($__pcProgress -ne 'ok') { Write-Warning "pwshCommander: progress stays in the terminal ($__pcProgress)." }
Remove-Variable __pcProgress

# cd typed in the terminal → the active panel follows.
$ExecutionContext.InvokeCommand.LocationChangedAction = {
    param($sender, $e)
    [PwshCommander.Bridge.Engine]::OnLocation($e.NewPath.Path, $e.NewPath.Provider.Name)
}

# Track when PSReadLine owns the console. Same body as PSReadLine's own PSConsoleHostReadLine,
# wrapped with enter/exit notifications.
function global:PSConsoleHostReadLine {
    $lastRunStatus = $?
    Microsoft.PowerShell.Core\Set-StrictMode -Off
    # Jobs started by the last command (Start-PcJob, Start-ThreadJob, &) show up in the jobs dropdown.
    try { [PwshCommander.Bridge.Jobs]::Sync(@(Microsoft.PowerShell.Core\Get-Job)) } catch { }
    [PwshCommander.Bridge.Engine]::EnterReadLine($lastRunStatus, $ExecutionContext.SessionState.Path.CurrentLocation.Path)
    try {
        [Microsoft.PowerShell.PSConsoleReadLine]::ReadLine($host.Runspace, $ExecutionContext, $lastRunStatus)
    }
    finally {
        [PwshCommander.Bridge.Engine]::ExitReadLine()
    }
}

# Runs on the pipeline thread when the bridge injects the wake chord.
function global:__PwshCmd_OnWake {
    [PwshCommander.Bridge.Engine]::BeginWake()
    $redraw = $false
    while ($null -ne ($r = [PwshCommander.Bridge.Engine]::Dequeue())) {
        if ($r.Kind -eq 'typed') {
            $line = $null; $cursor = 0
            [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
            [PwshCommander.Bridge.Engine]::SaveBuffer($line, $cursor)
            [Microsoft.PowerShell.PSConsoleReadLine]::RevertLine()
            [Microsoft.PowerShell.PSConsoleReadLine]::Insert($r.Script)
            [PwshCommander.Bridge.Engine]::MarkTyped($r.Id)
            [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
            return
        }
        try {
            . ([scriptblock]::Create($r.Script)) | Out-Null
            [PwshCommander.Bridge.Engine]::Reply($r.Id, $true, $null, $null)
        }
        catch {
            [PwshCommander.Bridge.Engine]::Reply($r.Id, $false, $null, $_.Exception.Message)
        }
        $redraw = $true
    }
    if ([PwshCommander.Bridge.Engine]::HasSavedBuffer) {
        $cursor = [PwshCommander.Bridge.Engine]::SavedCursor
        [Microsoft.PowerShell.PSConsoleReadLine]::Insert([PwshCommander.Bridge.Engine]::TakeSavedBuffer())
        [Microsoft.PowerShell.PSConsoleReadLine]::SetCursorPosition($cursor)
    }
    if ($redraw) { [Microsoft.PowerShell.PSConsoleReadLine]::InvokePrompt() }
}

Set-PSReadLineKeyHandler -Chord 'Ctrl+Alt+Shift+F24' -BriefDescription 'pwshCommander' -Description 'pwshCommander bridge wake-up (internal)' -ScriptBlock {
    param($key, $arg)
    __PwshCmd_OnWake
}

# Helpers available to users and to the UI's generated commands.
function global:Remove-ItemToRecycleBin {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory, ValueFromPipeline, ValueFromPipelineByPropertyName)][Alias('FullName', 'PSPath')][string[]]$LiteralPath)
    begin { Add-Type -AssemblyName Microsoft.VisualBasic }
    process {
        foreach ($p in $LiteralPath) {
            $full = Convert-Path -LiteralPath $p
            if (-not $PSCmdlet.ShouldProcess($full, 'Move to Recycle Bin')) { continue }
            if (Test-Path -LiteralPath $full -PathType Container) {
                [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($full, 'OnlyErrorDialogs', 'SendToRecycleBin')
            } else {
                [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($full, 'OnlyErrorDialogs', 'SendToRecycleBin')
            }
        }
    }
}

# Copy, move or delete as a background thread job that reports progress (the app's "As job" option).
# Paths are resolved now, against the current location; the job itself sees only absolute paths.
# Get-Job, Receive-Job and Stop-Job work on it as usual.
function global:Start-PcJob {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateSet('Copy', 'Move', 'Recycle', 'Delete')][string]$Operation,
        [Parameter(Mandatory, Position = 1)][Alias('FullName', 'PSPath')][string[]]$LiteralPath,
        [Parameter(Position = 2)][string]$Destination
    )
    $paths = @(foreach ($p in $LiteralPath) { Convert-Path -LiteralPath $p })
    if ($Operation -in 'Copy', 'Move') {
        if (-not $Destination) { throw "$Operation needs a destination." }
        $Destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
    }
    $what = if ($paths.Count -eq 1) { Split-Path -Leaf $paths[0] } else { "$($paths.Count) items" }
    $name = if ($Destination) { "$Operation $what → $Destination" } else { "$Operation $what" }

    Start-ThreadJob -Name $name -ArgumentList $Operation, $paths, $Destination -ScriptBlock {
        param([string]$Operation, [string[]]$Paths, [string]$Destination)
        $ProgressPreference = 'Continue'
        $st = @{ Done = 0L; Total = 0L; Next = 0L; Watch = [Diagnostics.Stopwatch]::StartNew(); Bytes = $Operation -eq 'Copy' }

        function Format-Size([long]$n) {
            if ($n -ge 1GB) { '{0:0.0} GB' -f ($n / 1GB) } elseif ($n -ge 1MB) { '{0:0.0} MB' -f ($n / 1MB) } elseif ($n -ge 1KB) { '{0:0} KB' -f ($n / 1KB) } else { "$n B" }
        }
        # Throttled to 4 updates a second; the app polls the job's progress stream.
        function Report([string]$current, [switch]$Force, [string]$Status) {
            $now = $st.Watch.ElapsedMilliseconds
            if (-not $Force -and $now -lt $st.Next) { return }
            $st.Next = $now + 250
            $pct = if ($st.Total -gt 0) { [int][Math]::Min(100, 100 * $st.Done / $st.Total) } else { 0 }
            if (-not $Status) {
                $Status = if ($st.Bytes) { "$(Format-Size $st.Done) of $(Format-Size $st.Total)" } else { "$($st.Done) of $($st.Total) items" }
            }
            Write-Progress -Activity $Operation -Status $Status -CurrentOperation $current -PercentComplete $pct
        }

        $destIsDir = $Destination -and (Test-Path -LiteralPath $Destination -PathType Container)
        if ($Operation -in 'Copy', 'Move' -and $Paths.Count -gt 1 -and -not $destIsDir) {
            New-Item -ItemType Directory -Path $Destination -Force | Out-Null
            $destIsDir = $true
        }

        # Work list. Copy expands folders into files so progress follows the bytes copied.
        $work = [Collections.Generic.List[hashtable]]::new()
        foreach ($src in $Paths) {
            $item = Get-Item -LiteralPath $src -Force
            $target = if ($destIsDir) { Join-Path $Destination $item.Name } else { $Destination }
            if ($Operation -ne 'Copy') { $work.Add(@{ Src = $item.FullName; Dst = $target }); $st.Total++; continue }
            if (-not $item.PSIsContainer) { $work.Add(@{ Src = $item.FullName; Dst = $target; Size = $item.Length }); $st.Total += $item.Length; continue }
            $work.Add(@{ Dir = $target })
            $root = $item.FullName.TrimEnd('\').Length
            foreach ($c in Get-ChildItem -LiteralPath $item.FullName -Recurse -Force) {
                $t = Join-Path $target $c.FullName.Substring($root).TrimStart('\')
                if ($c.PSIsContainer) { $work.Add(@{ Dir = $t }) }
                else { $work.Add(@{ Src = $c.FullName; Dst = $t; Size = $c.Length }); $st.Total += $c.Length }
                Report $c.Name -Status "Counting… $($work.Count) items"
            }
        }
        if ($Operation -eq 'Recycle') { Add-Type -AssemblyName Microsoft.VisualBasic }

        foreach ($w in $work) {
            try {
                if ($w.Dir) { [void][IO.Directory]::CreateDirectory($w.Dir); continue }
                $leaf = Split-Path -Leaf $w.Src
                Report $leaf
                switch ($Operation) {
                    'Copy' {
                        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($w.Dst))
                        if ($w.Size -lt 32MB) { [IO.File]::Copy($w.Src, $w.Dst, $true); $st.Done += $w.Size; break }
                        # Large file: stream it so progress moves; a partial file is removed if stopped or failed.
                        $ok = $false
                        $in = [IO.File]::OpenRead($w.Src)
                        try {
                            $out = [IO.File]::Create($w.Dst)
                            try {
                                $buf = [byte[]]::new(4MB)
                                while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) { $out.Write($buf, 0, $n); $st.Done += $n; Report $leaf }
                            }
                            finally { $out.Dispose() }
                            $ok = $true
                        }
                        finally {
                            $in.Dispose()
                            if (-not $ok) { [IO.File]::Delete($w.Dst) }
                        }
                        [IO.File]::SetLastWriteTimeUtc($w.Dst, [IO.File]::GetLastWriteTimeUtc($w.Src))
                        [IO.File]::SetAttributes($w.Dst, [IO.File]::GetAttributes($w.Src))
                    }
                    'Move' { Move-Item -LiteralPath $w.Src -Destination $w.Dst -ErrorAction Stop; $st.Done++ }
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

# User extension point: %APPDATA%\pwshCommander\startup.ps1 is dot-sourced here.
$__pcStartup = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'pwshCommander\startup.ps1'
if (Test-Path -LiteralPath $__pcStartup) { . $__pcStartup }
Remove-Variable __pcStartup -ErrorAction SilentlyContinue
