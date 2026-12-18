# Describers: a sample pwshCommander plugin for the explain viewer (Ctrl+Shift+F3; docs/plugins.md, Describers).
#
# describers\invoice.md is a Markdown describer: the app reads it from the plugin's describers folder by itself.
# This file registers one with a facts script, for checksum files (SHA256SUMS, *.sha256, *.md5).

<#
.SYNOPSIS
Facts of a checksum file: how many files it lists, the algorithm (from the hash length) and how many are missing.
#>
function Get-ChecksumFileFacts([string]$Path) {
    $dir = Split-Path -Parent $Path
    $entries = @(Get-Content -LiteralPath $Path | Where-Object { $_ -match '^\s*([0-9a-fA-F]{32,128})\s+\*?(.+?)\s*$' } |
            ForEach-Object { [pscustomobject]@{ Hash = $Matches[1]; Name = $Matches[2] } })
    $algorithm = if ($entries) { @{ 32 = 'MD5'; 40 = 'SHA1'; 64 = 'SHA256'; 96 = 'SHA384'; 128 = 'SHA512' }[$entries[0].Hash.Length] }
    $missing = @($entries | Where-Object { -not (Test-Path -LiteralPath (Join-Path $dir $_.Name) -PathType Leaf) })
    @{
        Summary  = "Checksum file, $($entries.Count) files"
        Rows     = [ordered]@{ 'Files listed' = $entries.Count; Algorithm = $algorithm; 'Missing files' = $missing.Count }
        Markdown = if ($missing) { "Missing: " + (($missing | Select-Object -First 10 | ForEach-Object { '`' + $_.Name + '`' }) -join ', ') }
    }
}

# -Facts runs in the listing runspaces, like a drive's or a column's scriptblocks: it sees this plugin's functions,
# never the user's session, and stops after 10 seconds.
Register-PcDescriber checksum-file -Extension sha256, sha256sums, sha512, md5 -Kind File -Facts {
    param($Path, $Item)
    Get-ChecksumFileFacts $Path
} -Instructions @'
This is a checksum file: it lists files with their hashes, so a download or a copy can be verified.
Say which files it covers and what they probably are, which algorithm it uses, and whether files are missing next
to it. Do not try to verify the hashes yourself.
'@
