# Azure plugin entry script (sign-in command, menu and hotlist entries follow in a later task).

# The table view of Azure: items (Get-ChildItem in the terminal, the panel's format view). Appending the same file
# again on a reload replaces nothing twice.
Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Azure.format.ps1xml')
