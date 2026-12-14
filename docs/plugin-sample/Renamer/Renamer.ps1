# Renamer: a sample plugin for pwshCommander (docs/plugins.md, "Dialogs").
#
#   Command  "Rename with pattern…" (renamer), also in the item menu of file-system panels: a dialog that renames
#            the selection with find and replace (or a regular expression) and a case, with a live preview.
#
# The dialog (Show-PcDialog) shows at once and returns; its -Preview and -Command run as text in the background
# lane, where the plugin is loaded too: they use Get-PcRenamerPlan below and their parameters, nothing of the
# session. On Rename, the command -Command returns is typed in the terminal, like any other.

# The new name of each item: the rows of the preview, and what the command renames.
function Get-PcRenamerPlan {
    param($Values, $Items)
    foreach ($item in $Items) {
        $path = if ($item -is [System.IO.FileSystemInfo]) { $item.FullName } else { "$item" }
        $name = Split-Path -Leaf $path
        $new = $name
        if ($Values.Find) {
            if ($Values.Regex) {
                try { $new = [regex]::Replace($name, $Values.Find, $Values.Replace, 'IgnoreCase') }
                catch { throw "Find is not a valid regular expression: $($_.Exception.InnerException.Message)" }
            } else {
                $new = $name.Replace($Values.Find, $Values.Replace, [StringComparison]::OrdinalIgnoreCase)
            }
        }
        switch ($Values.Case) {
            'Lower' { $new = $new.ToLowerInvariant() }
            'Upper' { $new = $new.ToUpperInvariant() }
        }
        [pscustomobject]@{ Name = $name; 'New name' = $new; Path = $path }
    }
}

# Shows the dialog for the selection ($sel), or for -Items.
function Show-PcRenamer {
    param($Items = $sel)
    Show-PcDialog -Title 'Rename with pattern' -OkLabel 'Rename' -Items $Items -Fields @(
        @{ Name = 'Find'; Label = '&Find' }
        @{ Name = 'Replace'; Label = '&Replace with' }
        @{ Name = 'Regex'; Label = 'Regular e&xpression'; Type = 'Bool' }
        @{ Name = 'Case'; Label = '&Case'; Type = 'Choice'; Options = 'Keep', 'Lower', 'Upper' }
    ) -Preview {
        param($Values, $Items)
        Get-PcRenamerPlan $Values $Items | Select-Object Name, 'New name'
    } -Command {
        param($Values, $Items)
        $renames = @(Get-PcRenamerPlan $Values $Items | Where-Object { $_.Name -cne $_.'New name' })
        if ($renames.Count -eq 0) { throw 'Nothing to rename: the new names are the same as the old ones.' }
        # One line, one history entry: Rename-Item for each name that changes. Names are quoted with the app's
        # Quote, which also doubles the typographic quotes (‘ ’ ‚ ‛) PowerShell reads as quotes: a file name or a
        # Replace text cannot end the string and add a command.
        $q = { param($s) [PwshCommander.Bridge.Engine]::Quote($s) }
        ($renames | ForEach-Object {
            "Rename-Item -LiteralPath $(& $q $_.Path) -NewName $(& $q $_.'New name')"
        }) -join '; '
    }
}

Add-PcCommand renamer { Show-PcRenamer } -Title 'Rename with pattern…' -Silent
Add-PcMenuItem 'Rename with pattern…' renamer -Provider FileSystem