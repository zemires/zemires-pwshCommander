# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# pwshCommander: startup script of every listing runspace (Lister.cs). Loads the key-mapping DSL and the
# plugins the main session loaded, so plugin functions (and the drives plugins register) work in listings.
# Must never throw: a failing startup script would keep the runspace from opening, and listings would fail.
# Errors are dropped here; the main session reports the same ones.
try {
    . (Join-Path $PSScriptRoot 'dsl.ps1')
    . (Join-Path $PSScriptRoot 'plugins.ps1')
    __pcResetKeys
    # Register-PcColumn ignores this runspace's registrations: the main session's count.
    $global:__pcPool = $true
    __pcImportPlugins ([PwshCommander.Bridge.Plugins]::Current)
}
catch { }
$Error.Clear()
