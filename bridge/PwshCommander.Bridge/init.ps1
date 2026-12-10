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

# User extension point: %APPDATA%\pwshCommander\startup.ps1 is dot-sourced here.
$__pcStartup = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'pwshCommander\startup.ps1'
if (Test-Path -LiteralPath $__pcStartup) { . $__pcStartup }
Remove-Variable __pcStartup -ErrorAction SilentlyContinue
