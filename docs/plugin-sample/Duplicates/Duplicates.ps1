# Duplicates: a sample plugin for pwshCommander (docs/plugins.md, "List actions").
#
#   Command  "Find duplicates…" (palette; FileSystem folders): every file under the active panel's folder whose
#            content another file there has, in a list popup, one group after the other.
#   In the list:
#     Del     moves the selected files (or the one under the cursor) to the Recycle Bin and takes them out of
#             the list. Select the copies to drop, not the one to keep.
#     Ctrl+H  shows their SHA-256 hashes in the terminal.
#   The list's other keys work as in any list (F3 views, Ctrl+Enter goes to the file, …).

# Only files of the same size can be equal, so only those are hashed. Empty files are left out.
function Find-PcDuplicates {
    param([string]$Path = $PWD.ProviderPath)
    $files = Get-ChildItem -LiteralPath $Path -File -Recurse -ErrorAction SilentlyContinue |
        Where-Object Length -gt 0 |
        Group-Object Length | Where-Object Count -gt 1 |
        ForEach-Object Group
    $dups = $files | ForEach-Object {
        $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash
        if ($hash) { $_ | Add-Member -NotePropertyName Hash -NotePropertyValue $hash -Force -PassThru }
    } | Group-Object Hash | Where-Object Count -gt 1 | ForEach-Object { $_.Group | Sort-Object FullName }

    # Each action's Command is typed in the session, with $sel and $selPaths set to the list's items.
    Show-PcList $dups -Title "Duplicates in $(Split-Path -Leaf $Path)" -Actions @(
        @{ Key = 'Del'; Title = 'Recycle'; Command = { Remove-ItemToRecycleBin -LiteralPath $selPaths }; Drop = $true }
        @{ Key = 'Ctrl+H'; Title = 'Hashes'; Command = { Get-FileHash -LiteralPath $selPaths | Format-Table Hash, Path -AutoSize } }
    )
}

Add-PcCommand duplicates -Title 'Find duplicates…' -Provider FileSystem { Find-PcDuplicates }