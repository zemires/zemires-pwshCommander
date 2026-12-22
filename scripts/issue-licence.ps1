# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

#Requires -Version 7.4
<#
.SYNOPSIS
Issues a pwshCommander business licence key, signed in Azure Key Vault.

.DESCRIPTION
Builds the key's payload, has Key Vault sign it (ES256, `az keyvault key sign`: the private key never leaves the
vault), checks the signature against the public key in src-tauri/licence-keys.json, as the app will, and writes the
key: `PCMD1-<payload>.<signature>` (src-tauri/src/licence.rs). Signing needs `az login` to the zemires tenant and the
"Key Vault Crypto User" role (or higher) on the vault.

.EXAMPLE
pwsh scripts/issue-licence.ps1 -Id PC-2026-0001 -Name 'Example AG' -Seats 5
#>
[CmdletBinding()]
param(
    # The licence's number, as on the invoice.
    [Parameter(Mandatory)][ValidatePattern('^\S.{0,99}$')][string] $Id,
    # The licensee: the company (or person) the licence is for, as the app shows it.
    [Parameter(Mandatory)][ValidateLength(1, 200)][string] $Name,
    # business or site; test makes a key the app refuses once its signature checks (licence.rs's test fixture).
    [ValidateSet('business', 'site', 'test')][string] $Type = 'business',
    [ValidateRange(1, 1000000)][int] $Seats = 1,
    # YYYY-MM-DD; today by default.
    [string] $Issued = (Get-Date -Format 'yyyy-MM-dd'),
    # YYYY-MM-DD: releases up to this date are covered; one year after -Issued by default.
    [string] $UpdatesUntil,
    # The signing key's kid in licence-keys.json; the last one by default.
    [string] $Kid
)
$ErrorActionPreference = 'Stop'

function Assert-Date([string] $Value, [string] $Parameter) {
    $d = [datetime]::MinValue
    if (-not [datetime]::TryParseExact($Value, 'yyyy-MM-dd', [cultureinfo]::InvariantCulture, 'None', [ref] $d)) {
        throw "-$Parameter must be a date as YYYY-MM-DD: $Value"
    }
    $d
}
function ConvertTo-Base64Url([byte[]] $Bytes) {
    [Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

$issuedDate = Assert-Date $Issued 'Issued'
if (-not $UpdatesUntil) { $UpdatesUntil = $issuedDate.AddYears(1).ToString('yyyy-MM-dd') }
if ((Assert-Date $UpdatesUntil 'UpdatesUntil') -lt $issuedDate) { throw '-UpdatesUntil is before -Issued.' }

$keys = (Get-Content -Raw (Join-Path $PSScriptRoot '..\src-tauri\licence-keys.json') | ConvertFrom-Json).keys
$key = if ($Kid) { $keys | Where-Object kid -EQ $Kid } else { $keys[-1] }
if (-not $key) { throw "No key with kid '$Kid' in licence-keys.json." }

# Field order and names as licence.rs reads them (it refuses unknown fields).
$payload = [ordered]@{
    v = 1; kid = $key.kid; id = $Id; type = $Type; name = $Name; seats = $Seats; issued = $Issued; updatesUntil = $UpdatesUntil
} | ConvertTo-Json -Compress
$head = 'PCMD1-' + (ConvertTo-Base64Url ([Text.Encoding]::UTF8.GetBytes($payload)))
$signed = [Text.Encoding]::ASCII.GetBytes($head)

$digest = [Convert]::ToBase64String([Security.Cryptography.SHA256]::HashData($signed))
$reply = az keyvault key sign --id $key.vaultKey --algorithm ES256 --digest $digest -o json
if ($LASTEXITCODE) { throw 'Key Vault did not sign (az login to the zemires tenant, and a Key Vault crypto role on the vault?).' }
$signature = [Convert]::FromBase64String(($reply | ConvertFrom-Json).signature)

# The same check as the app's, against the public key it ships.
$ecdsa = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECParameters]@{
        Curve = [Security.Cryptography.ECCurve+NamedCurves]::nistP256
        Q     = [Security.Cryptography.ECPoint]@{ X = [Convert]::FromBase64String($key.x); Y = [Convert]::FromBase64String($key.y) }
    })
if (-not $ecdsa.VerifyData($signed, $signature, [Security.Cryptography.HashAlgorithmName]::SHA256)) {
    throw "The signature does not verify with licence-keys.json's key '$($key.kid)': is its vaultKey the key x/y came from?"
}

Write-Verbose $payload
"$head.$(ConvertTo-Base64Url $signature)"
