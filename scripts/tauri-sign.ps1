# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Signs one file of the Tauri build with Azure Artifact Signing, as electron-builder does for the Electron build
# (same account, profile and timestamp). tauri build calls it through bundle.windows.signCommand for the app,
# the uninstaller and the installer; the release workflow passes that setting, so local builds stay unsigned.
# Signs in through DefaultAzureCredential, i.e. the workflow's Azure CLI login.
param([Parameter(Mandatory)][string]$File)

$ErrorActionPreference = 'Stop'
if (-not (Get-Module -ListAvailable TrustedSigning)) {
  Install-Module TrustedSigning -RequiredVersion 0.5.8 -Scope CurrentUser -Force -Repository PSGallery
}
Invoke-TrustedSigning `
  -Endpoint 'https://swn.codesigning.azure.net/' `
  -CodeSigningAccountName 'zmrs-p1-asa-signing' `
  -CertificateProfileName 'zemires-public' `
  -Files $File `
  -FileDigest SHA256 `
  -TimestampRfc3161 'http://timestamp.acs.microsoft.com' `
  -TimestampDigest SHA256
# Tauri restores the app exe in target/release after bundling, so a check there sees it unsigned: check each
# file here, right after signing, and stop the build on a bad one.
$sig = Get-AuthenticodeSignature -LiteralPath $File
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, )CN=zemires GmbH(,|$)' -or -not $sig.TimeStamperCertificate) {
  throw "$File is not signed by zemires GmbH with a timestamp: $($sig.Status) $($sig.StatusMessage)"
}
"verified: $(Split-Path -Leaf $File) · $($sig.Status) · $($sig.SignerCertificate.Subject)"
