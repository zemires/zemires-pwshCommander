# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Checksums: checksum files (issue #35), shipped with pwshCommander.
#
#   "Create checksum files…" (checksums-create; palette, item menu after Pack…): a dialog for the selection (folders
#   with every file below them) with the algorithm, one checksum file per file (next to it) or one for all (in the
#   folder of the selection, named after it), and a preview of the files it writes. OK types New-ChecksumFile.
#   "Verify checksums" (checksums-verify; palette, item menu of .sha256, .md5, .sha1, .sha384 and .sha512 files):
#   types Show-ChecksumVerify, which checks every file listed and shows the result in the list popup, failures
#   first. "Compare files by checksum" (checksums-compare; palette): the two selected files of the active panel, or
#   its cursor item and the other panel's, typed as Compare-FileChecksum.
#
# Lines are written as sha256sum -b and Total Commander write them: "<lower-case hex> *<name>", names relative to the
# checksum file ("sub\a.txt"), LF line ends, UTF-8 without BOM. Reading also takes "<hash>  <name>", BSD tags
# ("SHA256 (name) = hash"), "/" in names, and ";" or "#" comments. Hashing is the bridge's Get-PcFileHash (API 1.5):
# streamed, with progress on large files, stopped by Ctrl+C.

# Algorithms a checksum file can be written with, and the extension it gets.
$script:ChecksumsWrite = [ordered]@{ SHA256 = 'sha256'; MD5 = 'md5'; SHA1 = 'sha1'; SHA512 = 'sha512' }
# Extensions read as checksum files, and the algorithm each names.
$script:ChecksumsByExtension = @{ sha256 = 'SHA256'; md5 = 'MD5'; sha1 = 'SHA1'; sha384 = 'SHA384'; sha512 = 'SHA512' }
# Hex length → algorithm, for files whose extension does not say.
$script:ChecksumsByLength = @{ 32 = 'MD5'; 40 = 'SHA1'; 64 = 'SHA256'; 96 = 'SHA384'; 128 = 'SHA512' }

# ---------------------------------------------------------------- helpers

# Whether a path is a checksum file (by its extension).
function Test-ChecksumName([string]$Path) {
    $script:ChecksumsByExtension.ContainsKey([IO.Path]::GetExtension($Path).TrimStart('.').ToLowerInvariant())
}

# Full paths of items: files and folders as their FullName, strings as they are.
function Get-ChecksumItemPaths {
    param($Items)
    foreach ($item in $Items) {
        if ($item -is [System.IO.FileSystemInfo]) { $item.FullName }
        elseif ($item -is [string]) { $item }
        elseif ($null -ne $item.FullName) { "$($item.FullName)" }
        elseif ($null -ne $item.PSPath) { "$($item.PSPath)" }
    }
}

# A path as a full path on disk (also from a PSPath such as Microsoft.PowerShell.Core\FileSystem::C:\x).
function Resolve-ChecksumPath([string]$Path) {
    $provider = $null
    $drive = $null
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path, [ref]$provider, [ref]$drive)
    if ($provider.Name -ne 'FileSystem') { throw "Checksums work on files on disk: $Path" }
    $full
}

# The folder that holds all the paths (their parents' common folder), or $null when they are on different drives.
function Get-ChecksumBase([string[]]$Paths) {
    $base = $null
    foreach ($p in $Paths) {
        $dir = [IO.Path]::GetDirectoryName($p.TrimEnd('\'))
        if (-not $dir) { $dir = $p }
        if ($null -eq $base) { $base = $dir; continue }
        while ($base -and -not ($dir -eq $base -or $dir.StartsWith($base.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase))) {
            $base = [IO.Path]::GetDirectoryName($base)
        }
        if (-not $base) { return $null }
    }
    $base
}

# The name a checksum file for one for all gets without its extension: the item's name for one item, else the
# folder's (checksums in a drive's root).
function Get-ChecksumDefaultName([string[]]$Paths) {
    if (@($Paths).Count -eq 1) { return [IO.Path]::GetFileName($Paths[0].TrimEnd('\')) }
    $base = Get-ChecksumBase $Paths
    $leaf = if ($base) { [IO.Path]::GetFileName($base.TrimEnd('\')) }
    if ($leaf) { $leaf } else { 'checksums' }
}

# The files to hash: files as they are, folders with every file below them; checksum files are left out.
function Get-ChecksumInput {
    param([string[]]$LiteralPath)
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $skipped = 0
    $files = foreach ($p in $LiteralPath) {
        if (Test-Path -LiteralPath $p -PathType Container) {
            Get-ChildItem -LiteralPath $p -File -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object FullName
        } elseif (Test-Path -LiteralPath $p -PathType Leaf) {
            $p
        } else {
            Write-Error "Not found: $p"
        }
    }
    $list = foreach ($f in $files) {
        if (Test-ChecksumName $f) { $skipped++; continue }
        if ($seen.Add($f)) { $f }
    }
    [pscustomobject]@{ Files = @($list); Skipped = $skipped }
}

# ---------------------------------------------------------------- create

<#
.SYNOPSIS
What New-ChecksumFile would write: per checksum file, its path, the folder names are relative to, and the files.
#>
function Get-ChecksumPlan {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][string[]]$LiteralPath,
        [ValidateSet('SHA256', 'MD5', 'SHA1', 'SHA512')][string]$Algorithm = 'SHA256',
        [switch]$PerFile,
        [string]$Name
    )
    $paths = @($LiteralPath | ForEach-Object { (Resolve-ChecksumPath $_).TrimEnd('\') })
    $ext = $script:ChecksumsWrite[$Algorithm.ToUpperInvariant()]
    $in = Get-ChecksumInput $paths
    if ($in.Files.Count -eq 0) {
        throw $(if ($in.Skipped) { 'Nothing to hash: the selection holds only checksum files.' } else { 'Nothing to hash: no files in the selection.' })
    }
    if ($PerFile) {
        foreach ($f in $in.Files) {
            [pscustomobject]@{ Path = "$f.$ext"; Base = [IO.Path]::GetDirectoryName($f); Files = @($f); Skipped = $in.Skipped }
        }
        return
    }
    $base = Get-ChecksumBase $paths
    if (-not $base) { throw 'The items are on different drives: create one checksum file per file instead.' }
    if (-not $Name) { $Name = Get-ChecksumDefaultName $paths }
    $Name = $Name.Trim()
    if ($Name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) { throw "Not a valid file name: $Name" }
    # A checksum extension typed in the name is replaced by the algorithm's.
    if (Test-ChecksumName $Name) { $Name = [IO.Path]::GetFileNameWithoutExtension($Name) }
    if (-not $Name) { throw 'Give the checksum file a name.' }
    $out = Join-Path $base "$Name.$ext"
    [pscustomobject]@{ Path = $out; Base = $base; Files = @($in.Files | Where-Object { $_ -ne $out }); Skipped = $in.Skipped }
}

<#
.SYNOPSIS
Writes checksum files for files and folders (every file below them): one for all, in their folder, or with
-PerFile one next to each file. Lines are "<hash> *<name>", names relative to the checksum file.
.EXAMPLE
New-ChecksumFile -LiteralPath $selPaths -Algorithm MD5
#>
function New-ChecksumFile {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][string[]]$LiteralPath,
        [ValidateSet('SHA256', 'MD5', 'SHA1', 'SHA512')][string]$Algorithm = 'SHA256',
        [switch]$PerFile,
        [string]$Name,
        [switch]$PassThru
    )
    $plan = @(Get-ChecksumPlan -LiteralPath $LiteralPath -Algorithm $Algorithm -PerFile:$PerFile -Name $Name -ErrorAction Stop)
    $total = [Math]::Max(1, ($plan | ForEach-Object { $_.Files.Count } | Measure-Object -Sum).Sum)
    $done = 0
    $hashed = 0
    $failed = 0
    $written = [Collections.Generic.List[string]]::new()
    $utf8 = [Text.UTF8Encoding]::new($false)
    foreach ($p in $plan) {
        $lines = [Collections.Generic.List[string]]::new()
        foreach ($f in $p.Files) {
            $rel = [IO.Path]::GetRelativePath($p.Base, $f)
            Write-Progress -Id 2 -Activity "Creating checksum files ($Algorithm)" -Status $rel -PercentComplete (100 * $done / $total)
            $done++
            $h = Get-PcFileHash -LiteralPath $f -Algorithm $Algorithm
            if ($h) {
                $lines.Add("$($h.Hash.ToLowerInvariant()) *$rel")
                $hashed++
            } else {
                $failed++
            }
        }
        if ($lines.Count) {
            [IO.File]::WriteAllText($p.Path, ($lines -join "`n") + "`n", $utf8)
            $written.Add($p.Path)
        }
    }
    Write-Progress -Id 2 -Activity 'Creating checksum files' -Completed
    $what = if ($written.Count -eq 1) { [IO.Path]::GetFileName($written[0]) } else { "$($written.Count) checksum files" }
    $msg = "Wrote $what ($hashed file$(if ($hashed -ne 1) { 's' }), $Algorithm)"
    if ($failed) { $msg += "; $failed could not be read" }
    if ($plan[0].Skipped) { $msg += "; $($plan[0].Skipped) checksum file$(if ($plan[0].Skipped -ne 1) { 's' }) left out" }
    Write-Host "$msg." -ForegroundColor $(if ($failed) { 'Yellow' } else { 'Green' })
    if ($PassThru) { $written | ForEach-Object { Get-Item -LiteralPath $_ } }
}

# The dialog's values as New-ChecksumFile's parameters.
function Get-ChecksumParameters($Values) {
    $alg = [string]$Values.Algorithm
    @{
        Algorithm = $(if ($script:ChecksumsWrite.Contains($alg)) { $alg } else { 'SHA256' })
        PerFile   = [bool]$Values.PerFile
        Name      = [string]$Values.Name
    }
}

# The dialog's preview: the checksum files it writes, with the number of files each lists.
function Get-ChecksumPreview($Values, $Items) {
    $p = Get-ChecksumParameters $Values
    $paths = @(Get-ChecksumItemPaths $Items)
    if ($paths.Count -eq 0) { return }
    $plan = @(Get-ChecksumPlan -LiteralPath $paths @p -ErrorAction Stop)
    foreach ($c in $plan) {
        $exists = Test-Path -LiteralPath $c.Path
        [pscustomobject]@{
            'Checksum file' = $(if ($p.PerFile) { $c.Path } else { [IO.Path]::GetFileName($c.Path) })
            Files           = $c.Files.Count
            Note            = $(if ($exists) { 'replaces the existing file' } else { '' })
            PcState         = $(if ($exists) { 'warning' } else { 'changed' })
        }
    }
    if ($plan[0].Skipped) {
        [pscustomobject]@{ 'Checksum file' = "$($plan[0].Skipped) checksum file(s) in the selection are left out"; Files = ''; Note = ''; PcState = 'muted' }
    }
}

# The dialog's OK: the New-ChecksumFile line, with only the options that differ from the defaults.
function Get-ChecksumCommand($Values, $Items) {
    $p = Get-ChecksumParameters $Values
    $paths = @(Get-ChecksumItemPaths $Items)
    $null = Get-ChecksumPlan -LiteralPath $paths @p -ErrorAction Stop
    $q = { param($s) [PwshCommander.Bridge.Engine]::Quote([string]$s) }
    # Up to three items by name; more as $selPaths, which holds the same items.
    $targets = if ($paths.Count -le 3) { ($paths | ForEach-Object { & $q $_ }) -join ', ' } else { '$selPaths' }
    $line = "New-ChecksumFile -LiteralPath $targets"
    if ($p.Algorithm -ne 'SHA256') { $line += " -Algorithm $($p.Algorithm)" }
    if ($p.PerFile) { $line += ' -PerFile' }
    elseif ($p.Name.Trim() -and $p.Name.Trim() -ne (Get-ChecksumDefaultName @($paths | ForEach-Object { (Resolve-ChecksumPath $_).TrimEnd('\') }))) {
        $line += " -Name $(& $q $p.Name.Trim())"
    }
    $line
}

<#
.SYNOPSIS
Asks how to create checksum files for the selection (or other items) and types New-ChecksumFile on OK.
#>
function Show-ChecksumDialog {
    param([object[]]$Items = @($sel))
    $paths = @(Get-ChecksumItemPaths $Items)
    if ($paths.Count -eq 0) { throw 'Create checksum files: select the files and folders to hash.' }
    $full = @($paths | ForEach-Object { (Resolve-ChecksumPath $_).TrimEnd('\') })
    Show-PcDialog -Title "Create checksum files ($($paths.Count) item$(if ($paths.Count -ne 1) { 's' }))" -OkLabel 'Create' -Items $Items -Fields @(
        @{ Name = 'Algorithm'; Label = '&Algorithm'; Type = 'Choice'; Options = @($script:ChecksumsWrite.Keys) }
        @{ Name = 'PerFile'; Label = 'One checksum file &per file, next to it'; Type = 'Bool'; Default = $false }
        @{ Name = 'Name'; Label = 'File &name (one for all; the extension follows the algorithm)'; Default = (Get-ChecksumDefaultName $full) }
    ) -Preview {
        param($Values, $Items)
        Get-ChecksumPreview $Values $Items
    } -Command {
        param($Values, $Items)
        Get-ChecksumCommand $Values $Items
    }
}

# ---------------------------------------------------------------- verify

<#
.SYNOPSIS
The entries of a checksum file: Algorithm (from a BSD tag, the file's extension or the hash's length), Hash and
Name; Line and Problem for a line that is not an entry.
#>
function Read-ChecksumFile {
    param([Parameter(Mandatory)][string]$LiteralPath)
    $ext = [IO.Path]::GetExtension($LiteralPath).TrimStart('.').ToLowerInvariant()
    $byExt = $script:ChecksumsByExtension[$ext]
    $n = 0
    foreach ($line in [IO.File]::ReadAllLines($LiteralPath)) {
        $n++
        $t = $line.Trim()
        if (-not $t -or $t[0] -in ';', '#') { continue }
        $alg = $null
        if ($t -match '^(MD5|SHA1|SHA256|SHA384|SHA512)\s*\((.+)\)\s*=\s*([0-9A-Fa-f]+)$') {
            $alg, $name, $hash = $Matches[1].ToUpperInvariant(), $Matches[2], $Matches[3]
        } elseif ($t -match '^([0-9A-Fa-f]+)\s+\*?(.+)$') {
            $hash, $name = $Matches[1], $Matches[2]
        } else {
            [pscustomobject]@{ Algorithm = $null; Hash = $null; Name = $t; Line = $n; Problem = 'not a checksum line' }
            continue
        }
        $byLength = $script:ChecksumsByLength[$hash.Length]
        if (-not $alg) { $alg = if ($byExt -and $byExt -eq $byLength) { $byExt } else { $byLength } }
        $problem = if (-not $alg) { "a hash of $($hash.Length) hex digits is no known algorithm's" }
        elseif ($byLength -ne $alg) { "not a $alg hash ($($hash.Length) hex digits)" }
        [pscustomobject]@{ Algorithm = $alg; Hash = $hash.ToUpperInvariant(); Name = $name; Line = $n; Problem = $problem }
    }
}

<#
.SYNOPSIS
Checks the files checksum files list. Per entry: Status (OK, FAILED, MISSING or ERROR), Name, Algorithm, Expected,
Actual, Path, ChecksumFile and Note.
#>
function Test-ChecksumFile {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('FullName', 'PSPath')]
        [string[]]$LiteralPath
    )
    process {
        foreach ($p in $LiteralPath) {
            $file = Resolve-ChecksumPath $p
            if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
                Write-Error "Not a file: $file"
                continue
            }
            $dir = [IO.Path]::GetDirectoryName($file)
            $entries = @(Read-ChecksumFile -LiteralPath $file)
            $i = 0
            foreach ($e in $entries) {
                $i++
                $name = $e.Name.Replace('/', '\')
                $full = if ([IO.Path]::IsPathRooted($name)) { $name } else { [IO.Path]::GetFullPath([IO.Path]::Combine($dir, $name)) }
                Write-Progress -Id 2 -Activity "Verifying $([IO.Path]::GetFileName($file))" -Status $e.Name -PercentComplete (100 * ($i - 1) / $entries.Count)
                $status, $actual, $note = 'OK', $null, ''
                if ($e.Problem) {
                    $status, $note = 'ERROR', "line $($e.Line): $($e.Problem)"
                } elseif (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
                    $status, $note = 'MISSING', 'file not found'
                } else {
                    $err = $null
                    $h = Get-PcFileHash -LiteralPath $full -Algorithm $e.Algorithm -ErrorAction SilentlyContinue -ErrorVariable err
                    if (-not $h) {
                        $status, $note = 'ERROR', $(if ($err) { $err[0].Exception.Message } else { 'stopped' })
                    } else {
                        $actual = $h.Hash
                        if ($actual -ne $e.Hash) { $status, $note = 'FAILED', 'the content differs' }
                    }
                }
                [pscustomobject]@{
                    Status       = $status
                    Name         = $e.Name
                    Algorithm    = $e.Algorithm
                    Expected     = $e.Hash
                    Actual       = $actual
                    Path         = $full
                    ChecksumFile = $file
                    Note         = $note
                }
            }
            Write-Progress -Id 2 -Activity 'Verifying' -Completed
        }
    }
}

# A Test-ChecksumFile result as a row of the list popup, with the file's path for the list's own keys.
function ConvertTo-ChecksumRow {
    param([Parameter(ValueFromPipeline)]$Result)
    begin { $columns = [string[]]('Status', 'Name', 'Algorithm', 'Note') }
    process {
        $r = $Result
        $row = [pscustomobject]@{
            Status        = $r.Status
            Name          = $r.Name
            Algorithm     = $r.Algorithm
            Note          = $r.Note
            Expected      = $r.Expected
            Actual        = $r.Actual
            ChecksumFile  = $r.ChecksumFile
            PSPath        = $r.Path
            PSIsContainer = $false
        }
        $set = [System.Management.Automation.PSPropertySet]::new('DefaultDisplayPropertySet', $columns)
        $row.PSObject.Members.Add([System.Management.Automation.PSMemberSet]::new('PSStandardMembers', [System.Management.Automation.PSMemberInfo[]]@($set)))
        $row
    }
}

# "3 OK, 1 failed, 2 missing".
function Get-ChecksumCountText($Results) {
    $n = @{}
    foreach ($r in $Results) { $n[$r.Status] = 1 + [int]$n[$r.Status] }
    $parts = @(
        if ($n.OK) { "$($n.OK) OK" }
        if ($n.FAILED) { "$($n.FAILED) failed" }
        if ($n.MISSING) { "$($n.MISSING) missing" }
        if ($n.ERROR) { "$($n.ERROR) error$(if ($n.ERROR -ne 1) { 's' })" }
    )
    $parts -join ', '
}

<#
.SYNOPSIS
Verifies checksum files and shows the result in the list popup, failures first; prints a summary line.
#>
function Show-ChecksumVerify {
    [CmdletBinding()]
    param([Parameter(Mandatory, Position = 0)][string[]]$LiteralPath)
    $files = @($LiteralPath | Where-Object { $_ })
    $results = @(Test-ChecksumFile -LiteralPath $files)
    $what = if ($files.Count -eq 1) { [IO.Path]::GetFileName((Resolve-ChecksumPath $files[0])) } else { "$($files.Count) checksum files" }
    if ($results.Count -eq 0) {
        Write-Warning "No checksums found in $what."
        return
    }
    $counts = Get-ChecksumCountText $results
    $bad = @($results | Where-Object Status -ne 'OK').Count
    Write-Host "$what`: $counts." -ForegroundColor $(if ($bad) { 'Red' } else { 'Green' })
    $order = @{ FAILED = 0; MISSING = 1; ERROR = 2; OK = 3 }
    $rows = $results | Sort-Object -Stable { $order[$_.Status] } | ConvertTo-ChecksumRow
    Show-PcList -InputObject @($rows) -Title "$what  ·  $counts" -Id 'checksums-verify'
}

# ---------------------------------------------------------------- compare

# The two files to compare: the two selected in the active panel, or its item and the other panel's one.
function Get-ChecksumComparePair {
    $active = @($selPaths | Where-Object { $_ })
    if ($active.Count -eq 2) { return $active }
    $others = @($otherPaths | Where-Object { $_ })
    if ($active.Count -eq 1 -and $others.Count -eq 1) { return @($active[0], $others[0]) }
    throw 'Compare by checksum: select two files in the active panel, or put the cursor on one file in each panel.'
}

<#
.SYNOPSIS
Compares two files by their hashes and says whether their content is the same. Without paths: the two selected
files of the active panel, or its item and the other panel's. -PassThru returns the result.
#>
function Compare-FileChecksum {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][string]$LiteralPath,
        [Parameter(Position = 1)][string]$OtherPath,
        [ValidateSet('SHA256', 'SHA1', 'SHA384', 'SHA512', 'MD5')][string]$Algorithm = 'SHA256',
        [switch]$PassThru
    )
    if (-not $LiteralPath -or -not $OtherPath) { $LiteralPath, $OtherPath = Get-ChecksumComparePair }
    $a, $b = foreach ($p in $LiteralPath, $OtherPath) {
        $full = Resolve-ChecksumPath $p
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "Not a file: $full" }
        Get-PcFileHash -LiteralPath $full -Algorithm $Algorithm -ErrorAction Stop
    }
    if (-not $a -or -not $b) { return }
    $same = $a.Hash -eq $b.Hash
    $result = [pscustomobject]@{ Same = $same; Algorithm = $a.Algorithm; Hash = $a.Hash; OtherHash = $b.Hash; Path = $a.Path; OtherPath = $b.Path }
    if ($PassThru) { return $result }
    Write-Host "$($a.Algorithm)  $($a.Hash)  $($a.Path)"
    Write-Host "$($b.Algorithm)  $($b.Hash)  $($b.Path)"
    if ($same) { Write-Host 'Same content.' -ForegroundColor Green }
    else { Write-Host "Different content$(if ($a.Length -ne $b.Length) { " (sizes $($a.Length) and $($b.Length))" })." -ForegroundColor Red }
}

# ---------------------------------------------------------------- commands, menu

Add-PcCommand checksums-create { Show-ChecksumDialog } -Title 'Create checksum files…' -Silent -Provider FileSystem
Add-PcCommand checksums-verify { Show-ChecksumVerify -LiteralPath $selPaths } -Title 'Verify checksums' -Provider FileSystem
Add-PcCommand checksums-compare { Compare-FileChecksum } -Title 'Compare files by checksum' -Provider FileSystem
Add-PcMenuItem 'Create checksum files…' checksums-create -After 'Pack…' -Provider FileSystem
Add-PcMenuItem 'Verify checksums' checksums-verify -Extension sha256, md5, sha1, sha384, sha512 -After 'Create checksum files…' -Provider FileSystem
