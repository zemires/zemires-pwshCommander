# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# pwshCommander's Azure token helper: a hidden child pwsh that loads Az.Accounts, so Azure.Core and MSAL never load
# into the user's session. Started by AzHelperSource (PwshCommander.Azure.dll) with -ParentId <pid>.
# Protocol, one JSON object per line: it writes {"ready":true,"az":true|false} first, then answers each request
# {"id":n,"tenant":"…"|null,"resource":"…"} with {"id":n,"token":"…","expiresOn":"<ISO 8601>"} or
# {"id":n,"error":"…","noAz":true|false}. Nothing else may reach stdout. It exits when stdin closes or the parent ends.
param([int] $ParentId)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
$VerbosePreference = 'SilentlyContinue'
$DebugPreference = 'SilentlyContinue'

$utf8 = [Text.UTF8Encoding]::new($false)
$out = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$out.AutoFlush = $true
$in = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)

function Send($obj) { $out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 3)) }

$parentStart = $null
if ($ParentId) {
    try { $parentStart = (Get-Process -Id $ParentId).StartTime } catch { exit 0 }
}
function Test-Parent {
    if (-not $ParentId) { return $true }
    $p = Get-Process -Id $ParentId -ErrorAction SilentlyContinue
    # A process id can be reused: the parent is the one that started when we did.
    return $null -ne $p -and ($null -eq $parentStart -or $p.StartTime -eq $parentStart)
}

$az = $true
try {
    Import-Module Az.Accounts -ErrorAction Stop -WarningAction SilentlyContinue *> $null
} catch {
    $az = $false
}
Send ([ordered]@{ ready = $true; az = $az })

while ($true) {
    # Wait for the next line, checking every 5 s that the parent still runs.
    $read = $in.ReadLineAsync()
    while (-not $read.Wait(5000)) {
        if (-not (Test-Parent)) { exit 0 }
    }
    $line = $read.Result
    if ($null -eq $line) { exit 0 }
    if (-not $line.Trim()) { continue }

    $id = $null
    try {
        $req = $line | ConvertFrom-Json
        $id = $req.id
        if (-not $az) {
            Send ([ordered]@{ id = $id; error = 'Az.Accounts is not installed'; noAz = $true })
            continue
        }
        $params = @{ ResourceUrl = [string]$req.resource; ErrorAction = 'Stop'; WarningAction = 'SilentlyContinue' }
        if ($req.tenant) { $params.TenantId = [string]$req.tenant }
        $t = Get-AzAccessToken @params 3> $null 6> $null
        $token = $t.Token
        if ($token -is [securestring]) { $token = ConvertFrom-SecureString -SecureString $token -AsPlainText }
        $expires = [DateTimeOffset]$t.ExpiresOn
        Send ([ordered]@{ id = $id; token = [string]$token; expiresOn = $expires.ToString('o', [Globalization.CultureInfo]::InvariantCulture) })
        $token = $null
        $t = $null
    } catch {
        $msg = ($_.Exception.Message -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 3) -join ' '
        Send ([ordered]@{ id = $id; error = [string]$msg; noAz = $false })
    }
}
