# LogTail: a sample plugin for pwshCommander (docs/plugins.md, "Terminal tabs").
#
#   Item menu  "Follow in a new tab" on .log and .txt files: a terminal tab of its own shows the file's last
#              40 lines and every line written to it afterwards. Ctrl+C there stops following; the tab stays.
#
# New-PcSession returns at once. The new tab types the command once its session is ready, so it is echoed
# and kept in that tab's history like a command you typed yourself.

# Opens the tab for one file. The path goes into the command text, so it is quoted with the app's Quote, which
# also doubles the typographic quotes PowerShell reads as quotes.
function Start-PcLogTail {
    param([Parameter(Mandatory)][string]$Path)
    $quoted = [PwshCommander.Bridge.Engine]::Quote($Path)
    New-PcSession -Command "Get-Content -LiteralPath $quoted -Wait -Tail 40" -Title "tail $(Split-Path -Leaf $Path)"
}

Add-PcMenuItem 'Follow in a new tab' { Start-PcLogTail $cur.FullName } -Extension log, txt -File