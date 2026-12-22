# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# PSScriptAnalyzer settings for the repository's PowerShell (scripts/lint-ps.ps1, CI's `pwsh-lint` job; the
# PowerShell extension for VS Code picks this file up too). Parse errors, errors and warnings fail; information
# (positional parameters) does not. The rules left out conflict with how the code is built on purpose.
@{
    # ParseError is a severity of its own: without it, a script that does not parse passes.
    Severity     = @('ParseError', 'Error', 'Warning')
    ExcludeRules = @(
        # init.ps1 is dot-sourced at global scope on purpose, and plugins share state through $global: variables.
        'PSAvoidGlobalVars'
        # Scripts (scripts/, the plugin sample) talk to the person running them.
        'PSAvoidUsingWriteHost'
        # Public *-Pc* commands and plugin commands are a frozen API (docs/plugins.md).
        'PSUseSingularNouns'
        # Everything runs in PowerShell 7, which reads UTF-8 without a BOM.
        'PSUseBOMForUnicodeEncodedFile'
        # Commands confirm through the app (overwrite questions), not -WhatIf/-Confirm on every function.
        'PSUseShouldProcessForStateChangingFunctions'
        # Thread jobs get their values through param() and -ArgumentList, which this rule does not recognise.
        'PSUseUsingScopeModifierInNewRunspaces'
        # Best-effort steps (job sync, plugin loading in the pool, optional media probes) ignore failures on purpose.
        'PSAvoidUsingEmptyCatchBlock'
        # Fixed signatures: argument completers, PSReadLine key handlers, describer and column callbacks.
        'PSReviewUnusedParameter'
    )
}
