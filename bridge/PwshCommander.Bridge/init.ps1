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
    # The last history entry tells whether a command ran; with $global:Error it gives the agent the last error.
    $lastHistory = Microsoft.PowerShell.Core\Get-History -Count 1
    [PwshCommander.Bridge.Engine]::EnterReadLine($lastRunStatus, $ExecutionContext.SessionState.Path.CurrentLocation.Path, $global:Error, $lastHistory, $global:LASTEXITCODE)
    try {
        [Microsoft.PowerShell.PSConsoleReadLine]::ReadLine($host.Runspace, $ExecutionContext, $lastRunStatus)
    }
    finally {
        [PwshCommander.Bridge.Engine]::ExitReadLine($(if ($global:Error.Count) { $global:Error[0] }))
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
            # The newest error so far: errors after it belong to this command (access denied → retry as admin).
            [PwshCommander.Bridge.Engine]::MarkTyped($r.Id, $(if ($global:Error.Count) { $global:Error[0] }))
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
    if ($redraw) { __PwshCmd_Redraw }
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
        if ($_.Exception -isnot [System.ArgumentOutOfRangeException] -and
            $_.Exception.InnerException -isnot [System.ArgumentOutOfRangeException]) { throw }
        # Handled here: keep it out of $Error, which the agent reads for the last error.
        if ($global:Error.Count -and [object]::ReferenceEquals($global:Error[0].Exception, $_.Exception)) { $global:Error.RemoveAt(0) }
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

# Copy, move, delete, pack or unpack as a background thread job that reports progress (the app's "As job"
# option). Paths are resolved now, against the current location; the job itself sees only absolute paths.
# Existing targets are asked about in the app while the job runs, unless -Force overwrites them.
# Get-Job, Receive-Job and Stop-Job work on it as usual.
function global:Start-PcJob {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateSet('Copy', 'Move', 'Recycle', 'Delete', 'Pack', 'Unpack', 'Extract')][string]$Operation,
        [Parameter(Mandatory, Position = 1)][Alias('FullName', 'PSPath')][string[]]$LiteralPath,
        [Parameter(Position = 2)][string]$Destination,
        [switch]$Force
    )
    # Copy and Move (Copy-PcItem, Move-PcItem), Pack (Compress-PcArchive into the zip $Destination), Unpack
    # (Expand-PcArchive of zip files into the folder $Destination) and Extract (Copy-PcArchiveItem of entries
    # out of an archive) run the bridge's cmdlets, which report their own progress. They share one overwrite
    # policy with the job (its name shows in the question; "Overwrite all" lasts for the job). Paths may point
    # into archives, which Convert-Path cannot resolve.
    if ($Operation -notin 'Recycle', 'Delete') {
        if (-not $Destination) { throw "$Operation needs a destination." }
        $resolve = { param($p) $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p) }
        $paths = @(foreach ($p in $LiteralPath) { & $resolve $p })
        $Destination = & $resolve $Destination
        $what = if ($paths.Count -eq 1) { Split-Path -Leaf $paths[0] } else { "$($paths.Count) items" }
        $name = "$Operation $what → $Destination"
        $policy = [PwshCommander.Bridge.OverwritePolicy]::new([bool]$Force, $name)
        $module = (Get-Module PwshCommander.Bridge).Path
        Start-ThreadJob -Name $name -ArgumentList $Operation, $paths, $Destination, $module, $policy -ScriptBlock {
            param([string]$Operation, [string[]]$Paths, [string]$Destination, [string]$Module, $Policy)
            $ProgressPreference = 'Continue'
            # The assembly is already loaded in this process; importing only makes its cmdlets visible here.
            Import-Module $Module
            switch ($Operation) {
                'Copy' { Copy-PcItem -LiteralPath $Paths -Destination $Destination -Policy $Policy }
                'Move' { Move-PcItem -LiteralPath $Paths -Destination $Destination -Policy $Policy }
                'Pack' { Compress-PcArchive -LiteralPath $Paths -DestinationPath $Destination -Policy $Policy }
                'Unpack' { Expand-PcArchive -LiteralPath $Paths -DestinationPath $Destination -Policy $Policy }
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

# ---------------------------------------------------------------- key mappings and context menu (keys.ps1)
# Two files are dot-sourced at global scope and call the functions below: the app's default keys.ps1
# (resources, replaced on update), then the user's keys.ps1 ($env:PWSHCMD_KEYS), which adds to it,
# overrides it (a later Set-PcKey / Add-PcCommand / Add-PcMenuItem / Add-PcToolbarItem of the same chord,
# name or title wins) or removes from it (Remove-PcKey / Remove-PcCommand / Remove-PcMenuItem /
# Remove-PcToolbarItem, Clear-PcKeys).
# Publish-PcKeys sends the result to the app. A binding is a UI action id / command name (string) or
# PowerShell (scriptblock, sent as text and run in this session, so functions defined in keys.ps1 are
# available to it).

$global:__pcDefaultKeysPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\keys.ps1'))
$global:__pcKeysPath = $env:PWSHCMD_KEYS

function global:Reset-PcKeys {
    $global:__pcKeys = @{
        keys     = [Collections.Generic.List[object]]::new()
        commands = [Collections.Generic.List[object]]::new()
        menu     = [Collections.Generic.List[object]]::new()
        toolbar  = [Collections.Generic.List[object]]::new()
        errors   = [Collections.Generic.List[string]]::new()
    }
}

# What a key or menu entry does: an action or command name, a { scriptblock }, or an agent prompt
# (-Prompt; -Edit puts it in the agent's input instead of sending it). A mistake is added to the errors and
# gives $null: no throw, since the loader also reports every new $Error entry, caught or not.
function global:ConvertTo-PcBinding($Do, [string]$What, [string]$Prompt, [switch]$Edit, [switch]$HasPrompt) {
    $e = if ($HasPrompt) {
        if ($null -ne $Do) { 'give an action, a { scriptblock } or -Prompt, not both.' }
        elseif (-not $Prompt.Trim()) { 'the prompt is empty.' }
        else { return @{ prompt = $Prompt; edit = [bool]$Edit } }
    }
    elseif ($Do -is [scriptblock]) { return @{ script = $Do.ToString().Trim() } }
    elseif ($Do -is [string] -and $Do) { return @{ action = $Do } }
    elseif ($null -eq $Do) { 'expected an action name, a { scriptblock } or -Prompt.' }
    else { "expected an action name, a { scriptblock } or -Prompt, got '$Do'." }
    $__pcKeys.errors.Add("${What}: $e")
    $null
}

<#
.SYNOPSIS
Binds a key chord (F5, Shift+F12, Ctrl+Q, Alt+X, Ctrl+Shift+Enter…) to a UI action, a command
defined with Add-PcCommand or Add-PcPrompt, or a PowerShell scriptblock. The selection variables ($sel,
$selPaths, $cur, $other, $otherPaths, $target, $source) are available to the scriptblock.
-Prompt 'text' sends the text to the agent instead (it sees the selection and the panels); with -Edit it
is put in the agent's input to finish first.
#>
function global:Set-PcKey {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Chord,
        [Parameter(Position = 1)]$Do,
        [string]$Prompt,
        [switch]$Edit,
        [string]$Title,
        [switch]$Silent,
        [switch]$Terminal
    )
    if (-not (Test-PcChord $Chord 'Set-PcKey')) { return }
    $b = ConvertTo-PcBinding $Do "Set-PcKey $Chord" $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
    if (-not $b) { return }
    $b.chord = $Chord; $b.title = $Title; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
    $__pcKeys.keys.Add($b)
}

function global:Test-PcChord([string]$Chord, [string]$What) {
    $mods = '(Ctrl\+)?(Alt\+)?(Shift\+)?'
    if ($Chord -match "^$mods(F([1-9]|1[0-9]|2[0-4])|[A-Z0-9]|Up|Down|Left|Right|PageUp|PageDown|Home|End|Enter|Esc|Tab|Space|Backspace|Ins|Del|ContextMenu|Num[-+*/]|[^\sA-Za-z0-9])$") { return $true }
    $__pcKeys.errors.Add("${What}: '$Chord' is not a key chord (examples: F5, Shift+F12, Ctrl+Q, Alt+Left).")
    $false
}

<#
.SYNOPSIS
Unbinds key chords, for example ones the default keys.ps1 binds: Remove-PcKey F7, Ctrl+U
#>
function global:Remove-PcKey {
    param([Parameter(Mandatory, Position = 0)][string[]]$Chord)
    # Sent as an entry, so the app applies it in order and compares chords in its normalized form.
    foreach ($c in $Chord) { if (Test-PcChord $c 'Remove-PcKey') { $__pcKeys.keys.Add(@{ chord = $c; remove = $true }) } }
}

<#
.SYNOPSIS
Defines a named PowerShell command: listed in the command palette, usable as Set-PcKey / Add-PcMenuItem target.
A command of the same name (from the default keys.ps1) is replaced.
#>
function global:Add-PcCommand {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Name,
        [Parameter(Mandatory, Position = 1)][scriptblock]$Script,
        [string]$Title,
        [switch]$Silent,
        [switch]$Terminal
    )
    $c = @{ name = $Name; title = $Title; script = $Script.ToString().Trim(); silent = [bool]$Silent; terminal = [bool]$Terminal }
    $i = Find-PcIndex $__pcKeys.commands 'name' $Name
    if ($i -ge 0) { $__pcKeys.commands[$i] = $c } else { $__pcKeys.commands.Add($c) }
}

<#
.SYNOPSIS
Removes named commands, for example ones the default keys.ps1 defines.
#>
function global:Remove-PcCommand {
    param([Parameter(Mandatory, Position = 0)][string[]]$Name)
    foreach ($n in $Name) {
        $i = Find-PcIndex $__pcKeys.commands 'name' $n
        if ($i -ge 0) { $__pcKeys.commands.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcCommand: no command '$n'.") }
    }
}

<#
.SYNOPSIS
Defines a named agent prompt: listed in the command palette, usable as Set-PcKey / Add-PcMenuItem target.
The agent gets the text with the selection and the panels; -Edit puts it in the agent's input to finish
first. It shares names with Add-PcCommand (one replaces the other; Remove-PcCommand removes it).
#>
function global:Add-PcPrompt {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Name,
        [Parameter(Mandatory, Position = 1)][AllowEmptyString()][string]$Prompt,
        [string]$Title,
        [switch]$Edit
    )
    $c = ConvertTo-PcBinding $null "Add-PcPrompt $Name" $Prompt -Edit:$Edit -HasPrompt
    if (-not $c) { return }
    $c.name = $Name; $c.title = $Title
    $i = Find-PcIndex $__pcKeys.commands 'name' $Name
    if ($i -ge 0) { $__pcKeys.commands[$i] = $c } else { $__pcKeys.commands.Add($c) }
}

# Index of the first entry whose $Field equals $Value (case-insensitive), else -1.
function global:Find-PcIndex($List, [string]$Field, [string]$Value) {
    for ($i = 0; $i -lt $List.Count; $i++) {
        if (-not $List[$i].separator -and [string]::Equals($List[$i][$Field], $Value, [StringComparison]::OrdinalIgnoreCase)) { return $i }
    }
    -1
}

<#
.SYNOPSIS
Adds an entry to the right-click menu of panel items. -Extension / -File / -Directory limit it to
matching items; with several selected items it shows only if every one matches.
An entry with the title of an existing one replaces it in place; -Before / -After 'Title' place the entry
(or a separator) next to an existing entry instead, moving it if it existed. Otherwise it goes at the end.
A -Before / -After entry that does not exist is reported, and the entry is added as without it.
-Prompt 'text' (and -Edit) asks the agent about the targeted items instead, as with Set-PcKey.
#>
function global:Add-PcMenuItem {
    param(
        [Parameter(Position = 0)][string]$Title,
        [Parameter(Position = 1)]$Do,
        [string[]]$Extension,
        [switch]$File,
        [switch]$Directory,
        [switch]$Separator,
        [string]$Prompt,
        [switch]$Edit,
        [switch]$Silent,
        [switch]$Terminal,
        [string]$Before,
        [string]$After
    )
    $what = if ($Separator) { 'Add-PcMenuItem -Separator' } else { "Add-PcMenuItem '$Title'" }
    if ($Before -and $After) { $__pcKeys.errors.Add("${what}: give -Before or -After, not both."); return }
    if ($Separator) { $b = @{ separator = $true } }
    else {
        if (-not $Title) { $__pcKeys.errors.Add('Add-PcMenuItem: a title is needed.'); return }
        $b = ConvertTo-PcBinding $Do $what $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
        if (-not $b) { return }
        $b.title = $Title; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
        $b.ext = @(foreach ($x in @($Extension)) { if ($x) { $x.TrimStart('.').ToLowerInvariant() } })
        $b.target = if ($Directory) { 'dir' } elseif ($File -or $b.ext.Count) { 'file' } else { 'all' }
    }
    Add-PcListEntry $__pcKeys.menu $b $(if ($Separator) { $null } else { $Title }) $Before $After $what 'menu entry'
}

# Puts an entry (menu or toolbar) into its list: next to the -Before / -After anchor (moving an existing
# entry of the same title), else in place of the entry with that title, else at the end.
function global:Add-PcListEntry($List, $Entry, [string]$Title, [string]$Before, [string]$After, [string]$What, [string]$Noun) {
    $own = if ($Title) { Find-PcIndex $List 'title' $Title } else { -1 }
    $anchor = if ($Before) { $Before } else { $After }
    if ($anchor -and -not [string]::Equals($anchor, $Title, [StringComparison]::OrdinalIgnoreCase)) {
        if ((Find-PcIndex $List 'title' $anchor) -ge 0) {
            if ($own -ge 0) { $List.RemoveAt($own) }
            $at = Find-PcIndex $List 'title' $anchor
            $List.Insert($(if ($After) { $at + 1 } else { $at }), $Entry)
            return
        }
        $__pcKeys.errors.Add("${What}: no $Noun '$anchor' to place it next to.")
    }
    if ($own -ge 0) { $List[$own] = $Entry } else { $List.Add($Entry) }
}

<#
.SYNOPSIS
Adds a button to the toolbar in the title bar. -Icon names one of the app's icons (back, forward, find,
pack, unpack, refresh, …; "View default key mappings" lists them) or is a character or emoji; without it a
UI action gets its own icon. -Tooltip adds to the hover text. Settings chooses icons, icons and text, or text.
An item with the title of an existing one replaces it in place; -Before / -After 'Title' place it (or a
separator) next to an existing item instead, as with Add-PcMenuItem.
#>
function global:Add-PcToolbarItem {
    param(
        [Parameter(Position = 0)][string]$Title,
        [Parameter(Position = 1)]$Do,
        [string]$Icon,
        [string]$Tooltip,
        [switch]$Separator,
        [string]$Prompt,
        [switch]$Edit,
        [switch]$Silent,
        [switch]$Terminal,
        [string]$Before,
        [string]$After
    )
    $what = if ($Separator) { 'Add-PcToolbarItem -Separator' } else { "Add-PcToolbarItem '$Title'" }
    if ($Before -and $After) { $__pcKeys.errors.Add("${what}: give -Before or -After, not both."); return }
    if ($Separator) { $b = @{ separator = $true } }
    else {
        if (-not $Title) { $__pcKeys.errors.Add('Add-PcToolbarItem: a title is needed.'); return }
        $b = ConvertTo-PcBinding $Do $what $Prompt -Edit:$Edit -HasPrompt:$PSBoundParameters.ContainsKey('Prompt')
        if (-not $b) { return }
        $b.title = $Title; $b.icon = $Icon; $b.tooltip = $Tooltip; $b.silent = [bool]$Silent; $b.terminal = [bool]$Terminal
    }
    Add-PcListEntry $__pcKeys.toolbar $b $(if ($Separator) { $null } else { $Title }) $Before $After $what 'toolbar item'
}

<#
.SYNOPSIS
Removes toolbar items by title, for example ones the default keys.ps1 adds.
#>
function global:Remove-PcToolbarItem {
    param([Parameter(Mandatory, Position = 0)][string[]]$Title)
    foreach ($t in $Title) {
        $i = Find-PcIndex $__pcKeys.toolbar 'title' $t
        if ($i -ge 0) { $__pcKeys.toolbar.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcToolbarItem: no toolbar item '$t'.") }
    }
}

<#
.SYNOPSIS
Removes right-click menu entries by title, for example ones the default keys.ps1 adds.
#>
function global:Remove-PcMenuItem {
    param([Parameter(Mandatory, Position = 0)][string[]]$Title)
    foreach ($t in $Title) {
        $i = Find-PcIndex $__pcKeys.menu 'title' $t
        if ($i -ge 0) { $__pcKeys.menu.RemoveAt($i) } else { $__pcKeys.errors.Add("Remove-PcMenuItem: no menu entry '$t'.") }
    }
}

<#
.SYNOPSIS
Drops everything defined so far (the defaults, when called from your keys.ps1): with -Keys, -Commands,
-Menu or -Toolbar only that part.
#>
function global:Clear-PcKeys {
    param([switch]$Keys, [switch]$Commands, [switch]$Menu, [switch]$Toolbar)
    $all = -not ($Keys -or $Commands -or $Menu -or $Toolbar)
    if ($all -or $Keys) { $__pcKeys.keys.Clear() }
    if ($all -or $Commands) { $__pcKeys.commands.Clear() }
    if ($all -or $Menu) { $__pcKeys.menu.Clear() }
    if ($all -or $Toolbar) { $__pcKeys.toolbar.Clear() }
}

function global:Publish-PcKeys {
    $data = @{
        defaultPath = $__pcDefaultKeysPath
        path     = $__pcKeysPath
        keys     = @($__pcKeys.keys)
        commands = @($__pcKeys.commands)
        menu     = @($__pcKeys.menu)
        toolbar  = @($__pcKeys.toolbar)
        errors   = @($__pcKeys.errors)
    }
    [PwshCommander.Bridge.Engine]::SendKeys((ConvertTo-Json $data -Depth 5 -Compress))
}

# PSReadLine's token colours (escape sequences, e.g. "`e[93m"), so the app highlights code (F3 viewer, agent) in
# the colours the terminal uses. Sent with the key mappings: after $PROFILE and startup.ps1, and on reload.
function global:Publish-PcColors {
    $o = Get-PSReadLineOption -ErrorAction SilentlyContinue
    if (-not $o) { return }
    $colors = @{}
    foreach ($n in 'Command', 'Comment', 'Keyword', 'String', 'Operator', 'Variable', 'Parameter', 'Type', 'Number', 'Member') {
        $v = $o.("${n}Color")
        if ($v -is [string] -and $v) { $colors[$n.ToLowerInvariant()] = $v }
    }
    [PwshCommander.Bridge.Engine]::SendColors((ConvertTo-Json $colors -Compress))
}

# Loads (or reloads: the app's "Reload key mappings") the default keys.ps1, then the user's:
# dot-sourced as `. $__pcLoadKeys`.
# - Statement by statement, so one bad line (a typo, a throw) is reported with its line number and the
#   rest of the file still loads.
# - Reload runs inside the bridge's wake handler (a function scope), so functions and variables the files
#   define are promoted to the global scope, where the key's scriptblocks run. At startup this is the
#   global scope already.
$global:__pcLoadKeys = {
    Reset-PcKeys
    foreach ($__pcFile in @(
            @{ path = $__pcDefaultKeysPath; leaf = 'keys.ps1 (default)'; required = $true }
            @{ path = $__pcKeysPath; leaf = 'keys.ps1'; required = $false })) {
        $__pcLeaf = $__pcFile.leaf
        if (-not $__pcFile.path) { continue }
        if (-not (Test-Path -LiteralPath $__pcFile.path)) {
            if ($__pcFile.required) { $__pcKeys.errors.Add("$($__pcFile.path) not found; using the built-in keys.") }
        }
        else {
            $__pcTokens = $null; $__pcParseErrors = $null
            $__pcAst = [System.Management.Automation.Language.Parser]::ParseFile($__pcFile.path, [ref]$__pcTokens, [ref]$__pcParseErrors)
            if ($__pcParseErrors) {
                foreach ($__pcE in $__pcParseErrors) { $__pcKeys.errors.Add("${__pcLeaf}: $($__pcE.Message) (line $($__pcE.Extent.StartLineNumber))") }
            }
            else {
                $__pcFnBefore = @{}
                foreach ($__pcF in Get-ChildItem function:) { $__pcFnBefore[$__pcF.Name] = $__pcF.ScriptBlock }
                $__pcVarBefore = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
                foreach ($__pcV in Get-Variable -Scope 0) { [void]$__pcVarBefore.Add($__pcV.Name) }

                foreach ($__pcStmt in $__pcAst.EndBlock.Statements) {
                    $__pcErrCount = $Error.Count
                    $__pcAt = " (line $($__pcStmt.Extent.StartLineNumber))"
                    try {
                        . ([scriptblock]::Create($__pcStmt.Extent.Text))
                        for ($__pcI = $Error.Count - $__pcErrCount - 1; $__pcI -ge 0; $__pcI--) {
                            $__pcKeys.errors.Add("${__pcLeaf}: $($Error[$__pcI].Exception.Message)$__pcAt")
                        }
                    }
                    catch { $__pcKeys.errors.Add("${__pcLeaf}: $($_.Exception.Message)$__pcAt") }
                }

                foreach ($__pcF in Get-ChildItem function:) {
                    if (-not $__pcFnBefore.ContainsKey($__pcF.Name) -or $__pcFnBefore[$__pcF.Name] -ne $__pcF.ScriptBlock) {
                        Set-Item -LiteralPath "function:global:$($__pcF.Name)" -Value $__pcF.ScriptBlock
                    }
                }
                foreach ($__pcV in Get-Variable -Scope 0) {
                    if ($__pcV.Name -notlike '__pc*' -and -not $__pcVarBefore.Contains($__pcV.Name)) {
                        Set-Variable -Scope Global -Name $__pcV.Name -Value $__pcV.Value
                    }
                }
            }
        }
    }
    Get-Variable -Scope 0 -Name '__pc*' | Where-Object Name -notin '__pcKeys', '__pcKeysPath', '__pcDefaultKeysPath', '__pcLoadKeys' |
        Remove-Variable -Scope 0 -ErrorAction SilentlyContinue
    Publish-PcKeys
    Publish-PcColors
}

# User extension point: %APPDATA%\pwshCommander\startup.ps1 is dot-sourced here.
$__pcStartup = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'pwshCommander\startup.ps1'
if (Test-Path -LiteralPath $__pcStartup) { . $__pcStartup }
Remove-Variable __pcStartup -ErrorAction SilentlyContinue

. $__pcLoadKeys

if ($env:PWSHCMD_KEYS_MIGRATED) {
    Write-Host "$($PSStyle.Foreground.Yellow)Your keys.ps1 was a full copy of the old default key mappings. It is saved as $env:PWSHCMD_KEYS_MIGRATED; the defaults now load from the app and keys.ps1 holds only your changes (Edit key mappings).$($PSStyle.Reset)"
}
