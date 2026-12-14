# Bookmarks: a sample plugin drive (see docs/plugins.md, "Drives").
#
# Bookmarks:\ lists web bookmarks in folders. They are kept in bookmarks.json next to this file; until it
# exists, two starter bookmarks show. Every runspace that loads the plugin (the terminal, each listing
# runspace) reads the file on every call, so a change made in one is seen by all.
#
#   F7         new folder                  New-Item -ItemType Directory -Path Bookmarks:\Work
#              new bookmark (terminal)     New-Item -Path Bookmarks:\Work\Docs -Value https://…
#   Shift+F6   rename                      Rename-Item
#   F8         delete (with what is in it) Remove-Item
#   F5         copy to a folder on disk as Internet shortcuts (.url)
#   F3         a bookmark's properties, its URL among them
#   F4         (in this drive only) opens the selected bookmarks in the browser: the command
#              "Open bookmarks" (bookmarks-open), also in the item menu here as "Open in browser".

# Plain variables stay private to this file; $script: ones are seen by the functions below when they run.
$script:BookmarksFile = Join-Path $PcPlugin.Dir 'bookmarks.json'

# The bookmarks, one object each: Path = 'Folder\Name', Url = '…' (or $null for a folder).
function Get-PcBookmarkData {
    if (-not (Test-Path -LiteralPath $script:BookmarksFile)) {
        [pscustomobject]@{ Path = 'PowerShell'; Url = $null }
        [pscustomobject]@{ Path = 'PowerShell\Documentation'; Url = 'https://learn.microsoft.com/powershell' }
        [pscustomobject]@{ Path = 'pwshCommander'; Url = 'https://zemires.io' }
        return
    }
    Get-Content -LiteralPath $script:BookmarksFile -Raw | ConvertFrom-Json | ForEach-Object { $_ }
}
function Save-PcBookmarkData($List) {
    ConvertTo-Json -InputObject @($List) -Depth 3 | Set-Content -LiteralPath $script:BookmarksFile -Encoding utf8
}

# The folder part of a path ('' at the root).
function Get-PcBookmarkParent([string]$Path) {
    $i = $Path.LastIndexOf('\')
    if ($i -lt 0) { '' } else { $Path.Substring(0, $i) }
}

# One item as the panels show it: Name and IsContainer are what a drive's items need; Url is the sample's own.
function ConvertTo-PcBookmarkItem($Bookmark) {
    [pscustomobject]@{
        PSTypeName  = 'Bookmarks.Item'
        Name        = Split-Path -Leaf $Bookmark.Path
        IsContainer = $null -eq $Bookmark.Url
        Url         = $Bookmark.Url
    }
}

function Test-PcBookmarkUnder([string]$Path, [string]$Folder) {
    $Path -eq $Folder -or $Path.StartsWith("$Folder\", [StringComparison]::OrdinalIgnoreCase)
}

Register-PcDrive Bookmarks -Description 'Web bookmarks' -Icon bookmark -List {
    param($Path)
    # Folders first, then by name; the panel sorts again by its own order.
    Get-PcBookmarkData | Where-Object { (Get-PcBookmarkParent $_.Path) -eq $Path } |
        Sort-Object { $null -ne $_.Url }, Path | ForEach-Object { ConvertTo-PcBookmarkItem $_ }
} -NewItem {
    param($Path, $ItemType, $Value)
    $data = [System.Collections.Generic.List[object]]@(Get-PcBookmarkData)
    if ($data | Where-Object Path -eq $Path) { throw "$Path exists already." }
    $folder = $ItemType -eq 'Directory'
    if (-not $folder -and -not "$Value") { throw 'A bookmark needs its URL: New-Item -Path Bookmarks:\Name -Value https://…' }
    $data.Add([pscustomobject]@{ Path = $Path; Url = if ($folder) { $null } else { "$Value" } })
    Save-PcBookmarkData $data
} -Rename {
    param($Path, $NewName)
    $parent = Get-PcBookmarkParent $Path
    $new = if ($parent) { "$parent\$NewName" } else { $NewName }
    $data = @(Get-PcBookmarkData)
    foreach ($b in $data) {
        if (Test-PcBookmarkUnder $b.Path $Path) { $b.Path = $new + $b.Path.Substring($Path.Length) }
    }
    Save-PcBookmarkData $data
} -Remove {
    param($Path)
    Save-PcBookmarkData @(Get-PcBookmarkData | Where-Object { -not (Test-PcBookmarkUnder $_.Path $Path) })
} -Copy {
    param($Path, $Destination)
    # $Destination is a full path: a folder on disk here; refuse other drives.
    if (-not [IO.Path]::IsPathFullyQualified($Destination) -or -not (Test-Path -LiteralPath $Destination -PathType Container)) {
        throw "Bookmarks are copied to a folder on disk, not to $Destination."
    }
    foreach ($b in Get-PcBookmarkData | Where-Object { $_.Url -and (Test-PcBookmarkUnder $_.Path $Path) }) {
        $file = Join-Path $Destination ((Split-Path -Leaf $b.Path) + '.url')
        Set-Content -LiteralPath $file -Value "[InternetShortcut]`r`nURL=$($b.Url)" -Encoding ascii
    }
}

Add-PcCommand bookmarks-open -Title 'Open bookmarks' -Silent {
    foreach ($p in $selPaths) {
        $item = Get-Item -LiteralPath $p
        if ($item.Url) { Start-Process $item.Url }
    }
}

# Scoped to the drive: F4 (edit, which a plugin drive cannot do) opens bookmarks instead, with its own title in
# the F-key bar; the menu entry shows on bookmarks of this drive only. Elsewhere F4 and the menu are as before.
Set-PcKey F4 bookmarks-open -Path 'Bookmarks:\' -Title 'Open'
Add-PcMenuItem 'Open in browser' bookmarks-open -Path 'Bookmarks:\' -File -After 'Open'