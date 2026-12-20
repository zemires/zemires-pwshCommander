# Git: in folders of a Git work tree, a Git column (git's two letters: index, work tree), names coloured by their
# state and the branch in the panel's status line. Script only, shipped and on by default; nothing is registered
# when git is not installed (Reload plugins after installing it).
# Built on the bridge's Get-PcGitRoot and Get-PcGitStatus and the deferred decorations (plugin API 1.7): the
# panel lists at once, the states follow when `git status` has answered. One `git status` per work tree serves the
# column, the colours and the status text (cached 1.5 s for the process).
# Tags: `git` in every folder of a work tree (not inside .git), `git-status` where the repository is not opted out
# (`git config pwshcommander.status false`, for huge repositories or slow shares). The column, colours and status
# text need `git-status`; commands scoped to `git` keep working in an opted-out repository.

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
}
