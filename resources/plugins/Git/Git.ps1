# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Git: in folders of a Git work tree, a Git column (git's two letters: index, work tree), names coloured by their
# state and the branch in the panel's status line. Script only, shipped and on by default; nothing is registered
# when git is not installed (Reload plugins after installing it).
# Built on the bridge's Get-PcGitRoot and Get-PcGitStatus and the deferred decorations (plugin API 1.7): the
# panel lists at once, the states follow when `git status` has answered. One `git status` per work tree serves the
# column, the colours and the status text (cached 1.5 s for the process).
# Tags: `git` in every folder of a work tree (not inside .git), `git-status` where the repository is not opted out
# (`git config pwshcommander.status false`, for huge repositories or slow shares). The column, colours and status
# text need `git-status`; commands scoped to `git` keep working in an opted-out repository.
# Commands (`-Tag git`, palette and item menu): stage, unstage, discard, diff, log, blame, the Changes list
# (Ctrl+Shift+G) and commit. Each types a visible command (history, $?), so the terminal shows what git did. No push,
# pull, fetch, branch or stash: the terminal is right there.

<#
.SYNOPSIS
The states of names in a folder of a work tree (name → PcGitState), or nothing outside one, when its status is
off, or when git failed.
#>
function Get-GitStates {
    param([Parameter(Mandatory)][string]$Folder, [string[]]$Names)
    $s = Get-PcGitStatus -LiteralPath $Folder
    if (-not $s -or $s.StatusOff -or $s.Error) { return }
    $s.StatesFor($Folder, $Names)
}

<#
.SYNOPSIS
A Git state's style: conflict red and bold, changed orange, new green, ignored dim. Changed is orange, not VS
Code's yellow, because yellow is the default selection colour: a changed file would look selected.
#>
function Get-GitStyle {
    param([Parameter(Mandatory)]$State)
    switch ([string]$State.Kind) {
        'Conflict' { @{ Color = 'red'; Bold = $true } }
        { $_ -in 'Modified', 'TypeChanged', 'Deleted' } { 'orange' }
        { $_ -in 'Added', 'Renamed', 'Copied', 'Untracked' } { 'green' }
        'Ignored' { @{ Dim = $true } }
    }
}

<#
.SYNOPSIS
The status line text for a work tree: ⎇ branch, ahead and behind its upstream, and a merge or rebase under way.
#>
function Get-GitStatusText {
    param([Parameter(Mandatory)]$Status)
    $name = if ($Status.Branch -eq '(detached)') { $Status.Head } elseif ($Status.Branch) { $Status.Branch } else { '?' }
    $text = "$([char]0x2387) $name"
    if ($Status.Ahead) { $text += " $([char]0x2191)$($Status.Ahead)" }
    if ($Status.Behind) { $text += " $([char]0x2193)$($Status.Behind)" }
    $op = switch ([string]$Status.Operation) {
        'Merge' { 'MERGING' }
        'Rebase' { 'REBASING' }
        'CherryPick' { 'CHERRY-PICKING' }
        'Revert' { 'REVERTING' }
        'Bisect' { 'BISECTING' }
    }
    if ($op) { $text += " $op" }
    $text
}

# ---------------------------------------------------------------- helpers of the commands

<#
.SYNOPSIS
Runs git in a work tree and returns its output as text (UTF-8, line ends as LF), without the terminal: for diffs,
logs and previews. Throws git's error text when it fails; -Ok names further exit codes that are no failure (1 for
`git diff --no-index`, which means "there are differences").
#>
function Invoke-GitCapture {
    param(
        [Parameter(Mandatory)][string]$Root,
        [Parameter(Mandatory)][string[]]$Arguments,
        [int[]]$Ok = @(0)
    )
    $git = (Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $psi = [Diagnostics.ProcessStartInfo]::new($git)
    foreach ($a in @('--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=off', '-c', 'color.ui=false', '-C', $Root) + $Arguments) { $psi.ArgumentList.Add($a) }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    # Empty input: git never waits on the console (hash-object --stdin reads nothing).
    $psi.RedirectStandardInput = $true
    $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $psi.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    $psi.Environment['GIT_OPTIONAL_LOCKS'] = '0'
    $psi.Environment['GIT_TERMINAL_PROMPT'] = '0'
    $psi.Environment['GIT_PAGER'] = 'cat'
    $p = [Diagnostics.Process]::Start($psi)
    try {
        $p.StandardInput.Close()
        $out = $p.StandardOutput.ReadToEndAsync()
        $err = $p.StandardError.ReadToEndAsync()
        if (-not $p.WaitForExit(30000)) {
            $p.Kill($true)
            throw "git $($Arguments[0]) did not answer within 30 s."
        }
        $p.WaitForExit()
        if ($p.ExitCode -notin $Ok) {
            $msg = $err.Result.Trim()
            throw $(if ($msg) { $msg } else { "git $($Arguments[0]) failed (exit code $($p.ExitCode))." })
        }
        $out.Result.Replace("`r`n", "`n")
    } finally { $p.Dispose() }
}

# A path as git takes it inside a work tree: relative to the root, with `/` ('.' for the root itself).
function ConvertTo-GitRelative([string]$Root, [string]$Path) {
    $rel = [IO.Path]::GetRelativePath($Root, $Path)
    if ($rel -eq '.') { '.' } else { $rel.Replace('\', '/') }
}

<#
.SYNOPSIS
Paths grouped by the work tree they are in: root → full paths. A path outside every work tree is a warning. With no
paths, the selection's ($selPaths), else the active panel's folder.
#>
function Group-GitPath {
    param([string[]]$LiteralPath)
    if (-not $LiteralPath) { $LiteralPath = @($global:selPaths) }
    if (-not $LiteralPath) { $LiteralPath = @($global:source) }
    $groups = [ordered]@{}
    foreach ($p in $LiteralPath) {
        if (-not $p) { continue }
        $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p).TrimEnd('\')
        if ($full -match '^[A-Za-z]:$') { $full += '\' }
        $r = Get-PcGitRoot -LiteralPath $full
        if (-not $r) {
            Write-Warning "Not in a Git work tree: $full"
            continue
        }
        if (-not $groups.Contains($r.Root)) { $groups[$r.Root] = [Collections.Generic.List[string]]::new() }
        $groups[$r.Root].Add($full)
    }
    $groups
}

<#
.SYNOPSIS
The work tree the Changes list and the commit dialog are for: of the given folder, else of the active panel's, else (the
item menu on a repository's folder, seen from outside it) of the selected folders. Throws outside a work tree, and
when the selection is in several.
#>
function Resolve-GitWorkTree([string]$LiteralPath) {
    $folder = if ($LiteralPath) { $LiteralPath } else { $global:source }
    $r = if ($folder) { Get-PcGitRoot -LiteralPath $folder }
    if (-not $r -and -not $LiteralPath) {
        $roots = @(@($global:selPaths) | Where-Object { $_ } | ForEach-Object { Get-PcGitRoot -LiteralPath $_ } | Sort-Object Root -Unique)
        if ($roots.Count -gt 1) { throw "Select one repository: the selected items are in $($roots.Count)." }
        $r = $roots | Select-Object -First 1
    }
    if (-not $r) { throw "Not in a Git work tree: $folder" }
    $r
}

# After git changed the index or the work tree: the next listing reads the status again, not the cached one.
function Update-GitCache([string]$Root) {
    $null = Get-PcGitStatus -LiteralPath $Root -Refresh -NoIgnored
}

# The status entries at or under the given full paths (a selected folder: everything changed in it).
function Get-GitChangeItem($Status, [string[]]$FullPath) {
    $want = @($FullPath | ForEach-Object { $_.TrimEnd('\') })
    foreach ($i in $Status.Items) {
        if ($i.Kind -eq 'Ignored') { continue }
        $f = $i.FullPath.TrimEnd('\')
        foreach ($w in $want) {
            if ($f -eq $w -or $f.StartsWith("$w\", [StringComparison]::OrdinalIgnoreCase) -or ($i.IsFolder -and $w.StartsWith("$f\", [StringComparison]::OrdinalIgnoreCase))) {
                $i
                break
            }
        }
    }
}

# Runs a git command visibly (its output in the terminal); false when it failed.
function Invoke-GitVisible([string]$Root, [string[]]$Arguments) {
    & git --literal-pathspecs -C $Root @Arguments
    $LASTEXITCODE -eq 0
}

# Whether the work tree has a commit yet (before the first one there is no HEAD to restore from).
function Test-GitHead([string]$Root) {
    & git -C $Root rev-parse --verify --quiet HEAD *> $null
    $LASTEXITCODE -eq 0
}

# ---------------------------------------------------------------- the commands

<#
.SYNOPSIS
Stages files and folders (git add -A: changes, new files and deletions), grouped per work tree.
#>
function Add-GitItem {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string[]]$LiteralPath)
    $failed = 0
    foreach ($g in (Group-GitPath $LiteralPath).GetEnumerator()) {
        $rel = @($g.Value | ForEach-Object { ConvertTo-GitRelative $g.Key $_ })
        if (-not (Invoke-GitVisible $g.Key (@('add', '-A', '--') + $rel))) { $failed++ }
        Update-GitCache $g.Key
    }
    if ($failed) { Write-Error 'git add failed.' -Category InvalidOperation }
}

<#
.SYNOPSIS
Restores files and folders: -Staged unstages them (the index from HEAD), -Worktree undoes their changes in the work
tree (from the index); both restore both from HEAD. Untracked files are not touched: Undo-GitChange recycles those.
#>
function Restore-GitItem {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string[]]$LiteralPath, [switch]$Staged, [switch]$Worktree)
    if (-not $Staged -and -not $Worktree) { throw 'Restore-GitItem: give -Staged, -Worktree or both.' }
    $failed = 0
    foreach ($g in (Group-GitPath $LiteralPath).GetEnumerator()) {
        $rel = @($g.Value | ForEach-Object { ConvertTo-GitRelative $g.Key $_ })
        $ok = if ($Staged -and -not $Worktree -and -not (Test-GitHead $g.Key)) {
            # No commit yet: unstaging is taking the files out of the index.
            Invoke-GitVisible $g.Key (@('rm', '--cached', '-r', '-q', '--') + $rel)
        } else {
            $how = @(if ($Staged) { '--staged' }) + @(if ($Worktree) { '--worktree' })
            Invoke-GitVisible $g.Key (@('restore') + $how + @('--') + $rel)
        }
        if (-not $ok) { $failed++ }
        Update-GitCache $g.Key
    }
    if ($failed) { Write-Error 'git restore failed.' -Category InvalidOperation }
}

<#
.SYNOPSIS
Discards the changes of files and folders: tracked files go back to the index (with -Staged: to HEAD, unstaged too);
untracked files, and with -Staged newly added ones, go to the Recycle Bin.
#>
function Undo-GitChange {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string[]]$LiteralPath, [switch]$Staged)
    $failed = 0
    foreach ($g in (Group-GitPath $LiteralPath).GetEnumerator()) {
        $root = $g.Key
        $s = Get-PcGitStatus -LiteralPath $root -Refresh -NoIgnored
        if ($s.Error) { throw $s.Error }
        $plan = Get-GitDiscardPlan $s @($g.Value) $Staged
        if ($plan.Unstage.Count -and -not (Invoke-GitVisible $root (@('restore', '--staged', '--') + $plan.Unstage))) { $failed++ }
        if ($plan.Restore.Count) {
            $how = if ($Staged) { @('--staged', '--worktree') } else { @('--worktree') }
            if (-not (Invoke-GitVisible $root (@('restore') + $how + @('--') + $plan.Restore))) { $failed++ }
        }
        foreach ($f in $plan.Recycle) {
            if (Test-Path -LiteralPath $f) {
                try { Remove-ItemToRecycleBin -LiteralPath $f -ErrorAction Stop } catch { $failed++; Write-Error $_ }
            }
        }
        Update-GitCache $root
    }
    if ($failed) { Write-Error 'Some changes could not be discarded.' -Category InvalidOperation }
}

# What discarding does with the changes at or under the paths: Restore (git paths), Unstage first (added files when
# unstaging too), Recycle (full paths of untracked items, and of added ones when unstaging), Rows for the dialog.
function Get-GitDiscardPlan($Status, [string[]]$FullPath, [bool]$Staged) {
    $plan = @{ Restore = [Collections.Generic.List[string]]::new(); Unstage = [Collections.Generic.List[string]]::new(); Recycle = [Collections.Generic.List[string]]::new(); Rows = [Collections.Generic.List[object]]::new() }
    $hasHead = Test-GitHead $Status.Root
    foreach ($i in Get-GitChangeItem $Status $FullPath) {
        $rel = $i.Path.Replace('\', '/')
        $x = $i.XY.Substring(0, 1)
        $y = $i.XY.Substring(1, 1)
        if ($i.Kind -eq 'Untracked') {
            $plan.Recycle.Add($i.FullPath.TrimEnd('\'))
            $what = 'deleted (Recycle Bin): it is not in Git'
            $state = 'error'
        } elseif ($x -eq 'A' -and ($Staged -or -not $hasHead)) {
            if ($Staged) {
                $plan.Unstage.Add($rel)
                $plan.Recycle.Add($i.FullPath)
                $what = 'unstaged, deleted (Recycle Bin): it is new'
                $state = 'error'
            } else {
                $plan.Restore.Add($rel)
                $what = 'work tree back to the staged version'
                $state = 'warning'
            }
        } elseif (-not $Staged -and $y -eq ' ') {
            $what = 'kept: only staged changes (also unstage to discard them)'
            $state = 'muted'
        } else {
            $plan.Restore.Add($rel)
            if ($i.OrigPath) { $plan.Restore.Add($i.OrigPath.Replace('\', '/')) }
            $what = if ($Staged) { 'back to the last commit' } else { 'back to the staged version' }
            $state = 'warning'
        }
        $plan.Rows.Add([pscustomobject]@{ Status = $i.XY; Path = $(if ($i.IsFolder) { "$rel/" } else { $rel }); 'What happens' = $what; PcState = $state })
    }
    $plan
}

<#
.SYNOPSIS
Asks before discarding changes (the item menu's "Discard changes…"): a preview of what is lost, "Also unstage".
#>
function Show-GitDiscardDialog {
    param([string[]]$LiteralPath)
    $groups = Group-GitPath $LiteralPath
    if ($groups.Count -eq 0) { throw 'Nothing to discard: the items are not in a Git work tree.' }
    $paths = @($groups.Values | ForEach-Object { $_ })
    $items = @($groups.GetEnumerator() | ForEach-Object { [pscustomobject]@{ Root = $_.Key; Paths = @($_.Value) } })
    $what = if ($paths.Count -eq 1) { Split-Path -Leaf $paths[0] } else { "$($paths.Count) items" }
    Show-PcDialog -Title "Discard changes: $what" -OkLabel 'Discard' -Items $items -Fields @(
        @{ Name = 'Staged'; Label = 'Also &unstage (back to the last commit)'; Type = 'Bool'; Default = $false }
    ) -Preview {
        param($Values, $Items)
        foreach ($g in $Items) {
            $s = Get-PcGitStatus -LiteralPath $g.Root -Refresh -NoIgnored
            if ($s.Error) { throw $s.Error }
            (Get-GitDiscardPlan $s @($g.Paths) ([bool]$Values.Staged)).Rows
        }
    } -Command {
        param($Values, $Items)
        $q = { param($s) [PwshCommander.Bridge.Engine]::Quote([string]$s) }
        $all = @($Items | ForEach-Object { $_.Paths })
        $n = 0
        foreach ($g in $Items) {
            $s = Get-PcGitStatus -LiteralPath $g.Root -Refresh -NoIgnored
            $p = Get-GitDiscardPlan $s @($g.Paths) ([bool]$Values.Staged)
            $n += $p.Restore.Count + $p.Unstage.Count + $p.Recycle.Count
        }
        if (-not $n) { throw 'Nothing to discard here.' }
        'Undo-GitChange ' + (($all | ForEach-Object { & $q $_ }) -join ', ') + $(if ($Values.Staged) { ' -Staged' })
    }
}

<#
.SYNOPSIS
The diff of files and folders in the viewer: work tree changes, then staged ones; untracked files in full.
#>
function Show-GitDiff {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string[]]$LiteralPath, [switch]$Window)
    $parts = [Collections.Generic.List[string]]::new()
    $names = [Collections.Generic.List[string]]::new()
    foreach ($g in (Group-GitPath $LiteralPath).GetEnumerator()) {
        $root = $g.Key
        $rel = @($g.Value | ForEach-Object { ConvertTo-GitRelative $root $_ })
        $g.Value | ForEach-Object { $names.Add((Split-Path -Leaf $_)) }
        $work = Invoke-GitCapture $root (@('diff', '--') + $rel)
        if ($work) { $parts.Add($work.TrimEnd("`n")) }
        if (Test-GitHead $root) {
            $staged = Invoke-GitCapture $root (@('diff', '--cached', '--') + $rel)
            if ($staged) { $parts.Add("# Staged`n" + $staged.TrimEnd("`n")) }
        }
        $s = Get-PcGitStatus -LiteralPath $root -Refresh -NoIgnored
        $new = @(Get-GitChangeItem $s @($g.Value) | Where-Object Kind -eq 'Untracked')
        $files = foreach ($i in $new) {
            if ($i.IsFolder) { Get-ChildItem -LiteralPath $i.FullPath -File -Recurse -Force -ErrorAction Ignore | Select-Object -First 50 }
            else { Get-Item -LiteralPath $i.FullPath -Force -ErrorAction Ignore }
        }
        foreach ($f in @($files | Select-Object -First 50)) {
            $d = Invoke-GitCapture $root @('diff', '--no-index', '--', '/dev/null', (ConvertTo-GitRelative $root $f.FullName)) -Ok 0, 1
            if ($d) { $parts.Add($d.TrimEnd("`n")) }
        }
    }
    $title = 'diff ' + $(if ($names.Count -eq 1) { $names[0] } else { "($($names.Count) items)" })
    if ($parts.Count -eq 0) {
        Write-Host "No changes: $($names -join ', ')"
        return
    }
    Show-PcViewer -Text ($parts -join "`n`n") -Title $title -Language diff -Window:$Window
}

<#
.SYNOPSIS
A file's or folder's history (the newest 300 commits) as a list: Enter or F3 shows a commit's diff of it, F4 the file as
it was then, Ctrl+C copies the hash.
#>
function Show-GitLog {
    [CmdletBinding()]
    # A list, as $selPaths is: the log is of its first item.
    param([Parameter(Position = 0)][string[]]$LiteralPath)
    $groups = Group-GitPath @($LiteralPath | Where-Object { $_ } | Select-Object -First 1)
    if ($groups.Count -eq 0) { return }
    $root = @($groups.Keys)[0]
    $full = @($groups.Values)[0][0]
    $rel = ConvertTo-GitRelative $root $full
    $file = Test-Path -LiteralPath $full -PathType Leaf
    $gitArgs = @('log', '-n', '300', '--date=short', '--format=%H%x1f%ad%x1f%an%x1f%s') + @(if ($file) { '--follow' }) + @('--', $rel)
    $rows = foreach ($line in (Invoke-GitCapture $root $gitArgs) -split "`n") {
        if (-not $line) { continue }
        $f = $line -split [char]0x1f
        $row = [pscustomobject]@{ Name = $f[0].Substring(0, 9); Date = $f[1]; Author = $f[2]; Hash = $f[0].Substring(0, 9); Subject = $f[3]; PSPath = $f[0] }
        $set = [Management.Automation.PSPropertySet]::new('DefaultDisplayPropertySet', [string[]]('Date', 'Author', 'Hash', 'Subject'))
        $row.PSObject.Members.Add([Management.Automation.PSMemberSet]::new('PSStandardMembers', [Management.Automation.PSMemberInfo[]]@($set)))
        $row
    }
    if (-not $rows) {
        Write-Host "No commits for $rel"
        return
    }
    $global:GitLog = @{ Root = $root; Path = $rel; File = $file }
    $name = if ($rel -eq '.') { Split-Path -Leaf $root } else { $rel }
    Show-PcList -InputObject @($rows) -Title "Log of $name  ·  $(@($rows).Count) commits" -Id 'git-log' -Actions @(
        @{ Key = 'Enter'; Title = 'Diff of the commit'; Command = { Show-GitCommit $selPaths } }
        @{ Key = 'F3'; Title = 'Diff of the commit'; Command = { Show-GitCommit $selPaths } }
        @{ Key = 'F4'; Title = 'File at the commit'; Command = { Show-GitCommitFile $selPaths } }
        @{ Key = 'Ctrl+C'; Title = 'Copy hash'; Command = { Set-Clipboard -Value ($selPaths -join "`r`n") } }
    )
}

<#
.SYNOPSIS
What a commit of the log changed in the logged file or folder, in the viewer.
#>
function Show-GitCommit {
    # The log list's items ($selPaths there) are hashes; a panel's are paths: for a path, its last commit.
    param([Parameter(Position = 0)][string[]]$Hash)
    $arg = @($Hash | Where-Object { $_ })[0]
    if (-not $arg) { $arg = @($global:selPaths)[0] }
    if (-not $arg) { throw 'Show-GitCommit: give a commit hash or a path.' }
    $format = '--format=commit %H%nAuthor: %an <%ae>%nDate:   %ad%n%n%B'
    if ($arg -notmatch '^[0-9a-fA-F]{4,64}$' -and (Test-Path -LiteralPath $arg)) {
        $groups = Group-GitPath @($arg)
        if ($groups.Count -eq 0) { return }
        $root = @($groups.Keys)[0]
        $full = @($groups.Values)[0][0]
        $rel = ConvertTo-GitRelative $root $full
        $h = (Invoke-GitCapture $root @('log', '-1', '--format=%H', '--', $rel)).Trim()
        if (-not $h) {
            Write-Host "No commits for $rel"
            return
        }
        $text = Invoke-GitCapture $root @('show', '--stat', '--patch', $format, $h, '--', $rel)
        return Show-PcViewer -Text $text -Title "$($h.Substring(0, 9)) $(Split-Path -Leaf $full)" -Language diff
    }
    # A hash: of the open log (its file or folder only), else the whole commit in this folder's work tree.
    $l = $global:GitLog
    $inLog = $l -and (Test-Path -LiteralPath $l.Root) -and $(try { $null = Invoke-GitCapture $l.Root @('cat-file', '-e', "$arg^{commit}"); $true } catch { $false })
    if ($inLog) {
        $root = $l.Root
        $limit = @('--', $l.Path)
    } else {
        $r = Get-PcGitRoot -LiteralPath (Get-Location).ProviderPath
        if (-not $r) { throw "Not in a Git work tree: $((Get-Location).ProviderPath)" }
        $root = $r.Root
        $limit = @()
    }
    $text = Invoke-GitCapture $root (@('show', '--stat', '--patch', $format, $arg) + $limit)
    $name = if ($limit) { " $(Split-Path -Leaf $l.Path)" } else { '' }
    Show-PcViewer -Text $text -Title "$($arg.Substring(0, [Math]::Min(9, $arg.Length)))$name" -Language diff
}

<#
.SYNOPSIS
The logged file as it was at a commit, in the viewer (highlighted by its extension).
#>
function Show-GitCommitFile {
    param([Parameter(Position = 0)][string[]]$Hash)
    $l = $global:GitLog
    if (-not $l) { throw 'Show-GitCommitFile: open a log first (Show-GitLog).' }
    if (-not $l.File) { throw 'The log is of a folder: F3 shows what a commit changed in it.' }
    $h = @($Hash)[0]
    # The file's name at that commit (a log with --follow goes past renames).
    $path = (Invoke-GitCapture $l.Root @('log', '-1', '--follow', '--format=', '--name-only', $h, '--', $l.Path)).Trim()
    if (-not $path) { $path = $l.Path }
    $text = Invoke-GitCapture $l.Root @('show', "${h}:$path")
    $ext = [IO.Path]::GetExtension($path).TrimStart('.')
    $view = @{ Text = $text; Title = "$(Split-Path -Leaf $path) @ $($h.Substring(0, 9))" }
    if ($ext -match '^[A-Za-z0-9+#_-]{1,24}$') { $view.Language = $ext }
    Show-PcViewer @view
}

<#
.SYNOPSIS
Who changed each line of a file last (git blame), in the viewer.
#>
function Show-GitBlame {
    [CmdletBinding()]
    # A list, as $selPaths is: the blame is of its first item.
    param([Parameter(Position = 0)][string[]]$LiteralPath, [switch]$Window)
    $groups = Group-GitPath @($LiteralPath | Where-Object { $_ } | Select-Object -First 1)
    if ($groups.Count -eq 0) { return }
    $root = @($groups.Keys)[0]
    $full = @($groups.Values)[0][0]
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "Blame needs a file: $full" }
    $text = Invoke-GitCapture $root @('blame', '--date=short', '--', (ConvertTo-GitRelative $root $full))
    Show-PcViewer -Text $text -Title "blame $(Split-Path -Leaf $full)" -Language text -Window:$Window
}

# The Changes list's rows for a status.
function ConvertTo-GitChangeRow {
    param([Parameter(ValueFromPipeline)]$Item)
    process {
        $i = $Item
        $x = $i.XY.Substring(0, 1)
        $y = $i.XY.Substring(1, 1)
        $staged = if ($i.Kind -in 'Untracked', 'Conflict') { '' } elseif ($x -ne ' ' -and $y -ne ' ') { 'partly' } elseif ($x -ne ' ') { 'yes' } else { 'no' }
        $path = $i.Path.Replace('\', '/')
        $row = [pscustomobject]@{
            Name          = $path
            Status        = $i.XY
            Change        = [string]$i.Kind
            Path          = $(if ($i.OrigPath) { "$($i.OrigPath.Replace('\', '/')) → $path" } elseif ($i.IsFolder) { "$path/" } else { $path })
            Staged        = $staged
            PSPath        = $i.FullPath.TrimEnd('\')
            PSIsContainer = $i.IsFolder
        }
        $set = [Management.Automation.PSPropertySet]::new('DefaultDisplayPropertySet', [string[]]('Status', 'Change', 'Path', 'Staged'))
        $row.PSObject.Members.Add([Management.Automation.PSMemberSet]::new('PSStandardMembers', [Management.Automation.PSMemberInfo[]]@($set)))
        $row
    }
}

<#
.SYNOPSIS
Every change of a work tree as a list (Ctrl+Shift+G): Ctrl+S stage, Ctrl+U unstage, Ctrl+D or F3 diff, Ctrl+Del
discard, Alt+C commit, Ctrl+R refresh. The list is refreshed in place after each.
#>
function Show-GitChanges {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$LiteralPath)
    $r = Resolve-GitWorkTree $LiteralPath
    $s = Get-PcGitStatus -LiteralPath $r.Root -Refresh -NoIgnored
    if ($s.Error) { throw $s.Error }
    $global:GitChanges = @{ Root = $r.Root }
    $items = @($s.Items | Where-Object Kind -ne 'Ignored')
    $what = if ($items.Count -eq 1) { '1 change' } else { "$($items.Count) changes" }
    Show-PcList -InputObject @($items | ConvertTo-GitChangeRow) -Title "Changes in $($r.Root)  ·  $(Get-GitStatusText $s)  ·  $what" -Id 'git-changes' -Actions @(
        @{ Key = 'Ctrl+S'; Title = 'Stage'; Command = { Add-GitItem $selPaths; Update-GitChanges } }
        @{ Key = 'Ctrl+U'; Title = 'Unstage'; Command = { Restore-GitItem -Staged $selPaths; Update-GitChanges } }
        @{ Key = 'Ctrl+D'; Title = 'Diff'; Command = { Show-GitDiff $selPaths } }
        @{ Key = 'F3'; Title = 'Diff'; Command = { Show-GitDiff $selPaths } }
        @{ Key = 'Ctrl+Del'; Title = 'Discard changes…'; Command = { Show-GitDiscardDialog $selPaths } }
        @{ Key = 'Alt+C'; Title = 'Commit…'; Command = { Show-GitCommitDialog $GitChanges.Root } }
        @{ Key = 'Ctrl+R'; Title = 'Refresh'; Command = { Update-GitChanges } }
    )
}

<#
.SYNOPSIS
Shows the Changes list again, of the work tree it last showed.
#>
function Update-GitChanges {
    if (-not $global:GitChanges) { return }
    Show-GitChanges -LiteralPath $global:GitChanges.Root
}

# The commit dialog's preview: what the commit will contain.
function Get-GitCommitPreview([string]$Root, [bool]$All, [bool]$Amend) {
    $hasHead = Test-GitHead $Root
    # Before the first commit the staged files are compared with the empty tree.
    $base = @(if (-not $hasHead) { (Invoke-GitCapture $Root @('hash-object', '-t', 'tree', '--stdin')).Trim() })
    $lines = @((Invoke-GitCapture $Root (@('diff', '--cached', '--name-status') + $base)) -split "`n" | Where-Object { $_ })
    $rows = [ordered]@{}
    foreach ($l in $lines) {
        $f = $l -split "`t"
        $rows[$f[-1]] = [pscustomobject]@{ Change = $f[0].Substring(0, 1); Path = $f[-1]; From = 'staged' }
    }
    if ($All -and $hasHead) {
        foreach ($l in ((Invoke-GitCapture $Root @('diff', '--name-status')) -split "`n" | Where-Object { $_ })) {
            $f = $l -split "`t"
            if (-not $rows.Contains($f[-1])) { $rows[$f[-1]] = [pscustomobject]@{ Change = $f[0].Substring(0, 1); Path = $f[-1]; From = 'work tree (-a)' } }
        }
    }
    if ($rows.Count -eq 0 -and $Amend) { [pscustomobject]@{ Change = ''; Path = '(only the message of the last commit changes)'; From = ''; PcState = 'muted' } }
    $rows.Values
}

<#
.SYNOPSIS
Commits (the item menu's "Commit…", Alt+C in the Changes list): a message, "Stage all tracked changes" (-a), "Amend";
the preview lists what the commit will contain.
#>
function Show-GitCommitDialog {
    param([string]$LiteralPath)
    $r = Resolve-GitWorkTree $LiteralPath
    $s = Get-PcGitStatus -LiteralPath $r.Root -Refresh -NoIgnored
    Show-PcDialog -Title "Commit to $(Get-GitStatusText $s) in $(Split-Path -Leaf $r.Root)" -OkLabel 'Commit' -Items @([pscustomobject]@{ Root = $r.Root }) -Fields @(
        @{ Name = 'Message'; Label = '&Message'; Type = 'Multiline'; Default = '' }
        @{ Name = 'All'; Label = 'Stage &all tracked changes (-a)'; Type = 'Bool'; Default = $false }
        @{ Name = 'Amend'; Label = 'A&mend the last commit'; Type = 'Bool'; Default = $false }
    ) -Preview {
        param($Values, $Items)
        Get-GitCommitPreview $Items[0].Root ([bool]$Values.All) ([bool]$Values.Amend)
    } -Command {
        param($Values, $Items)
        Get-GitCommitCommand $Items[0].Root $Values
    }
}

# The command the commit dialog types: git commit with the message as -m paragraphs (git joins them with a blank line).
function Get-GitCommitCommand([string]$Root, $Values) {
    $q = { param($s) [PwshCommander.Bridge.Engine]::Quote([string]$s) }
    $msg = ([string]$Values.Message).Replace("`r`n", "`n").Trim()
    if (-not $msg) { throw 'Write a commit message.' }
    if (-not $Values.Amend -and -not @(Get-GitCommitPreview $Root ([bool]$Values.All) $false).Count) {
        throw 'Nothing to commit: stage changes first (Ctrl+S in the Changes list), or check "Stage all tracked changes".'
    }
    $paras = @($msg -split "`n\s*`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $cmd = "git -C $(& $q $Root) commit"
    if ($Values.All) { $cmd += ' -a' }
    if ($Values.Amend) { $cmd += ' --amend' }
    foreach ($p in $paras) { $cmd += " -m $(& $q $p)" }
    $cmd
}

if (Get-Command git -CommandType Application -ErrorAction Ignore) {
    # At listing time (no process: a walk up to .git, cached 5 s), so the column's header and the keys follow at once.
    Register-PcFolderInfo Git -Provider FileSystem -Tag git -Test {
        param($Folder)
        [bool](Get-PcGitRoot -LiteralPath $Folder)
    }
    Register-PcFolderInfo GitStatus -Provider FileSystem -Tag git-status -Test {
        param($Folder)
        $r = Get-PcGitRoot -LiteralPath $Folder
        [bool]($r -and -not $r.StatusOff)
    } -Folder {
        param($Folder)
        $s = Get-PcGitStatus -LiteralPath $Folder
        if (-not $s -or $s.StatusOff) { return }
        if ($s.Error) { throw $s.Error }
        $title = $s.Root
        if ($s.Upstream) { $title += "`nUpstream: $($s.Upstream)" }
        @{ Status = Get-GitStatusText $s; Title = $title }
    }

    Register-PcColumn Git -Provider FileSystem -Tag git-status -Width 2 -Folder {
        param($Folder, $Names)
        $cells = @{}
        $states = Get-GitStates $Folder $Names
        if ($states) { foreach ($kv in $states.GetEnumerator()) { if ($kv.Value.XY) { $cells[$kv.Key] = $kv.Value.XY } } }
        $cells
    }

    Register-PcColor Git -Provider FileSystem -Tag git-status -Folder {
        param($Folder, $Names)
        $styles = @{}
        $states = Get-GitStates $Folder $Names
        if ($states) { foreach ($kv in $states.GetEnumerator()) { if ($st = Get-GitStyle $kv.Value) { $styles[$kv.Key] = $st } } }
        $styles
    }

    # Commands: in every folder of a work tree (tag `git`), also where the status is off.
    $git = @{ Tag = 'git' }
    Add-PcCommand git-stage { Add-GitItem $selPaths } -Title 'Git: Stage' @git
    Add-PcCommand git-unstage { Restore-GitItem -Staged $selPaths } -Title 'Git: Unstage' @git
    Add-PcCommand git-discard { Show-GitDiscardDialog $selPaths } -Title 'Git: Discard changes…' -Silent @git
    Add-PcCommand git-diff { Show-GitDiff $selPaths } -Title 'Git: Diff' @git
    Add-PcCommand git-log { Show-GitLog $selPaths } -Title 'Git: Log…' @git
    Add-PcCommand git-blame { Show-GitBlame $selPaths } -Title 'Git: Blame' @git
    Add-PcCommand git-changes { Show-GitChanges } -Title 'Git: Changes…' @git
    Add-PcCommand git-commit { Show-GitCommitDialog } -Title 'Git: Commit…' -Silent @git

    # As VS Code's Source Control; the others through the palette and the menu (bind your own in keys.ps1).
    Set-PcKey Ctrl+Shift+G git-changes @git

    # The item menu (also on a repository's folder in one that is in none: the app asks for the folder's own tags),
    # after "Calculate size" behind a separator: inserted last entry first, each right after it.
    Add-PcMenuItem 'Commit…' git-commit -After 'Calculate size' @git
    Add-PcMenuItem 'Changes…' git-changes -After 'Calculate size' @git
    Add-PcMenuItem 'Blame' git-blame -File -After 'Calculate size' @git
    Add-PcMenuItem 'Log…' git-log -After 'Calculate size' @git
    Add-PcMenuItem 'Diff' git-diff -After 'Calculate size' @git
    Add-PcMenuItem 'Discard changes…' git-discard -After 'Calculate size' @git
    Add-PcMenuItem 'Unstage' git-unstage -After 'Calculate size' @git
    Add-PcMenuItem 'Stage' git-stage -After 'Calculate size' @git
    Add-PcMenuItem -Separator -After 'Calculate size' @git
}
