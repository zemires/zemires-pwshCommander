# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Signs one file of the Tauri build with Azure Artifact Signing, as electron-builder does for the Electron build
# (same account, profile and timestamp). tauri build calls it through bundle.windows.signCommand for the app,
# the uninstaller and the installer; the release workflow passes that setting, so local builds stay unsigned.
# Signs in with the workflow's Azure CLI login only: the module's other credentials end in a browser sign-in,
# which nobody answers on a runner.
param([Parameter(Mandatory)][string]$File)

$ErrorActionPreference = 'Stop'
if (-not (Get-Module -ListAvailable TrustedSigning)) {
  Install-Module TrustedSigning -RequiredVersion 0.5.8 -Scope CurrentUser -Force -Repository PSGallery
}
$signing = @{
  ExcludeEnvironmentCredential = $true
  ExcludeWorkloadIdentityCredential = $true
  ExcludeManagedIdentityCredential = $true
  ExcludeSharedTokenCacheCredential = $true
  ExcludeVisualStudioCredential = $true
  ExcludeVisualStudioCodeCredential = $true
  ExcludeAzurePowerShellCredential = $true
  ExcludeAzureDeveloperCliCredential = $true
  ExcludeInteractiveBrowserCredential = $true
  Timeout = 180 # seconds; signing one file takes a few
}
try {
  Invoke-TrustedSigning @signing `
    -Endpoint 'https://swn.codesigning.azure.net/' `
    -CodeSigningAccountName 'zmrs-p1-asa-signing' `
    -CertificateProfileName 'zemires-public' `
    -Files $File `
    -FileDigest SHA256 `
    -TimestampRfc3161 'http://timestamp.acs.microsoft.com' `
    -TimestampDigest SHA256
} finally {
  # After its timeout the module leaves signtool running. It holds our output pipe, which tauri build reads to
  # the end, so the build would hang until the job's time limit instead of failing.
  Get-CimInstance Win32_Process -Filter "ParentProcessId = $PID AND Name = 'signtool.exe'" |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
# Tauri restores the app exe in target/release after bundling, so a check there sees it unsigned: check each
# file here, right after signing, and stop the build on a bad one.
$sig = Get-AuthenticodeSignature -LiteralPath $File
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, )CN=zemires GmbH(,|$)' -or -not $sig.TimeStamperCertificate) {
  throw "$File is not signed by zemires GmbH with a timestamp: $($sig.Status) $($sig.StatusMessage)"
}
"verified: $(Split-Path -Leaf $File) · $($sig.Status) · $($sig.SignerCertificate.Subject)"
