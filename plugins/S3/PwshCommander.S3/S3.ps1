# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# S3 plugin entry script: the table view, sign-in, presigned URLs, menu entries and the hotlist entry.
# Functions defined here are global in every runspace that loads the plugin; nothing here holds a credential.

if (-not (Get-FormatData PwshCommander.S3.Item -ErrorAction Ignore)) {
    try { Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'S3.format.ps1xml') -ErrorAction Stop } catch { if ($Error.Count) { $Error.RemoveAt(0) } }
}

# The profile folder of a path on the S3: drive (S3:\<profile>\...), or ''.
function Get-S3ProfileFolder([string] $Path) {
    if ($Path -match '^(?:[^:]*::)?S3:[\\/]+([^\\/]+)') { $Matches[1] } else { '' }
}

# Signs in for a profile of the S3: drive with the command its kind needs, typed visibly in the terminal (a browser
# prompt then belongs to a command the user sees). Without a profile: the default one.
function Connect-S3Profile {
    param([Parameter(Position = 0)] [string] $ProfileName)
    $kind = 'unknown'
    if ($ProfileName) {
        $item = Get-Item -LiteralPath "S3:\$ProfileName" -ErrorAction Ignore
        if ($item) { $ProfileName = $item.Profile; $kind = $item.CredentialKind }
    }
    if (-not (Get-Command aws -ErrorAction Ignore)) {
        Write-Warning 'Signing in needs the AWS CLI v2: winget install Amazon.AWSCLI (or set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY).'
        return
    }
    $p = if ($ProfileName) { @('--profile', $ProfileName) } else { @() }
    switch ($kind) {
        'environment' { Write-Warning 'The (environment) profile uses AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN: set them, then Ctrl+R.' }
        'sso' { aws sso login @p }
        'login' { aws login @p }
        'keys' { aws configure @p }
        { $_ -in 'role', 'web identity', 'process' } { aws sts get-caller-identity @p }
        default { aws login @p }
    }
}

Add-PcCommand s3-signin -Title 'Sign in to AWS…' {
    $p = if ($cur) { "$cur" } elseif ($source) { "$source" } else { '' }
    Connect-S3Profile (Get-S3ProfileFolder $p)
}

# Copies presigned GET URLs of objects to the clipboard, one per line. A URL signed with temporary credentials stops
# working when they expire; a warning says so.
function Copy-S3PresignedUrl {
    param([Parameter(Mandatory)] [string[]] $LiteralPath, [ValidateRange(1, 604800)] [int] $Seconds = 3600)
    $urls = foreach ($path in $LiteralPath) { [PwshCommander.S3.S3Presign]::Url($path, $Seconds) }
    Set-Clipboard (@($urls) -join "`r`n")
    $valid = [PwshCommander.S3.S3Presign]::Validity($LiteralPath[0], $Seconds)
    if ($valid -lt $Seconds) {
        Write-Warning "The credentials expire in $([TimeSpan]::FromSeconds($valid).ToString('hh\:mm\:ss')): the URL stops working then."
    }
    "Copied $(@($urls).Count) presigned URL(s), valid for $([TimeSpan]::FromSeconds($Seconds))."
}

function Show-S3Presign {
    Show-PcDialog -Title 'Copy presigned URL' -OkLabel 'Copy' -Items @($selPaths) -Fields @(
        @{ Name = 'Hours'; Label = '&Valid for (hours, up to 168)'; Type = 'Number'; Default = 1; Min = 1; Max = 168 }
    ) -Command {
        param($Values, $Items)
        $paths = @($Items | ForEach-Object { [PwshCommander.Bridge.Engine]::Quote("$_") }) -join ','
        "Copy-S3PresignedUrl -LiteralPath $paths -Seconds $([int]$Values.Hours * 3600)"
    }
}

# Forgets buckets opened by path (kept in s3-buckets.json), so the profile's listing no longer shows them.
function Remove-S3RememberedBucket {
    param([Parameter(Mandatory)] [string[]] $LiteralPath)
    foreach ($path in $LiteralPath) {
        if (-not [PwshCommander.S3.S3Catalog]::ForgetBucketAt($path)) { Write-Warning "$path is not a remembered bucket (it is listed by ListBuckets)." }
    }
}

Add-PcCommand s3-presign -Title 'Copy presigned URL…' -Provider S3 { Show-S3Presign }
Add-PcCommand s3-forget-bucket -Title 'Forget bucket' -Provider S3 { Remove-S3RememberedBucket -LiteralPath $selPaths }

# $sel holds plain path strings outside the file system, so the items are fetched from their paths.
Add-PcMenuItem 'Copy S3 URI' { Set-Clipboard (@(Get-Item -LiteralPath $selPaths | ForEach-Object Uri) -join "`r`n") } -Provider S3
Add-PcMenuItem 'Copy URL' { Set-Clipboard (@(Get-Item -LiteralPath $selPaths | ForEach-Object Url) -join "`r`n") } -Provider S3 -File
Add-PcMenuItem 'Copy presigned URL…' s3-presign -Provider S3 -File
Add-PcMenuItem 'Forget bucket' s3-forget-bucket -Provider S3 -Directory
Add-PcMenuItem 'Sign in to AWS…' s3-signin -Provider S3

Add-PcHotlistItem 'Amazon S3' 'S3:\' -Icon cloud
