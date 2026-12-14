# GitStatus: a sample plugin for pwshCommander (docs/plugins.md, "Columns").
#
#   Column  "Git" in file-system folders: a file's state in its repository, from `git status`:
#           M modified, A added, D deleted, R renamed, U conflict, ? untracked; empty when unchanged or
#           outside a repository. A folder shows M when something under it changed, ? when all of it is new.
#
# The value runs in the listing runspaces, once per item and in a time budget, so it must be cheap: one
# `git status` per folder, kept for 2 seconds in this plugin's own state. Without git on PATH, cells stay empty.

$script:pcGitCache = @{}

# Every changed path of the folder's repository, full path -> its letter (one lookup per folder, cached).
function Get-PcGitMap([string]$Dir) {
    $e = $script:pcGitCache[$Dir]
    if ($e -and ([DateTime]::UtcNow - $e.At).TotalSeconds -lt 2) { return $e.Map }
    $map = @{}
    if (Get-Command git -CommandType Application -ErrorAction Ignore) {
        $top = git -C $Dir rev-parse --show-toplevel 2>$null
        if ($LASTEXITCODE -eq 0 -and $top) {
            $top = [IO.Path]::GetFullPath($top)
            # -z: paths as they are (no quoting), each entry ends with NUL; a rename is followed by its old path.
            $fields = (git -C $top status --porcelain=v1 -z --untracked-files=normal 2>$null) -join '' -split "`0"
            for ($i = 0; $i -lt $fields.Count; $i++) {
                $f = $fields[$i]
                if ($f.Length -lt 4) { continue }
                $xy = $f.Substring(0, 2)
                $code = if ($xy -eq '??') { '?' } elseif ($xy[0] -ne ' ') { "$($xy[0])" } else { "$($xy[1])" }
                if ($code -eq 'C') { $code = 'R' }
                $full = Join-Path $top ($f.Substring(3).TrimEnd('/') -replace '/', '\')
                $map[$full] = $code
                if ($xy[0] -in 'R', 'C') { $i++ }
            }
        }
    }
    $script:pcGitCache[$Dir] = @{ At = [DateTime]::UtcNow; Map = $map }
    $map
}

function Get-PcGitState($Item) {
    $path = $Item.FullName.TrimEnd('\')
    $map = Get-PcGitMap (Split-Path -Parent $path)
    if ($map.ContainsKey($path)) { return $map[$path] }
    if (-not $Item.PSIsContainer) { return '' }
    # A folder: what changed under it.
    $under = @($map.Keys | Where-Object { $_.StartsWith($path + '\', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $map[$_] })
    if ($under.Count -eq 0) { '' } elseif ($under -ne '?') { 'M' } else { '?' }
}

Register-PcColumn -Name Git -Provider FileSystem -Width 3 -Value { param($Item) Get-PcGitState $Item }