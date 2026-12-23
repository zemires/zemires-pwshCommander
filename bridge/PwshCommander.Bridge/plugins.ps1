# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# pwshCommander: statement-by-statement loader for keys.ps1 and plugins, and the plugin loader.
# Dot-sourced by init.ps1 (the main session), pool.ps1 (every listing runspace) and the administrator helper,
# after dsl.ps1. Errors go to $__pcKeys.errors (__pcResetKeys creates it).

<#
Runs a script file statement by statement: dot-source it as
    . $__pcRunStatements <path> <leaf> <keepVariables>
so it runs in the caller's scope (global at startup, as keys.ps1 always did). One bad statement (a typo, a
throw, an error it writes, a mistake the DSL records) is reported as "<leaf>: <message> (line N)" and the rest
still runs. A file whose top level would end the session or the loader (exit, or break/continue outside a
loop) is refused whole.
Afterwards the functions, aliases and PSDrives the file created in a non-global scope (a reload runs inside the
wake handler's function) are promoted to the global scope, where key bindings, listings and the user's commands
find them; so are its new variables when <keepVariables> is true (keys.ps1; plugins keep theirs private and
use $script: / $global: for state that must last). Names starting with __pc are never promoted.
#>
$global:__pcRunStatements = {
    param([string]$__pcPath, [string]$__pcLeaf, [bool]$__pcKeepVariables)
    $__pcTokens = $null; $__pcParseErrors = $null
    $__pcAst = [System.Management.Automation.Language.Parser]::ParseFile($__pcPath, [ref]$__pcTokens, [ref]$__pcParseErrors)
    if ($__pcParseErrors) {
        foreach ($__pcE in $__pcParseErrors) { __pcAddError "${__pcLeaf}: $($__pcE.Message) (line $($__pcE.Extent.StartLineNumber))" 'ParseException' }
        return
    }
    $__pcUnsafe = __pcFindUnsafeStatement $__pcAst
    if ($__pcUnsafe) {
        $__pcKeys.errors.Add("${__pcLeaf}: '$($__pcUnsafe.Extent.Text)' at the top level would stop loading; the file was not loaded. Put it in a function, or use return inside one. (line $($__pcUnsafe.Extent.StartLineNumber))")
        return
    }

    $__pcFnBefore = @{}
    foreach ($__pcF in Get-ChildItem function:) { $__pcFnBefore[$__pcF.Name] = $__pcF.ScriptBlock }
    $__pcAliasBefore = @{}
    foreach ($__pcA in Get-Alias -Scope 0 -ErrorAction Ignore) { $__pcAliasBefore[$__pcA.Name] = $__pcA.Definition }
    $__pcDriveBefore = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($__pcD in Get-PSDrive -Scope 0 -ErrorAction Ignore) { [void]$__pcDriveBefore.Add($__pcD.Name) }
    $__pcVarBefore = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($__pcV in Get-Variable -Scope 0) { [void]$__pcVarBefore.Add($__pcV.Name) }

    foreach ($__pcStmt in $__pcAst.EndBlock.Statements) {
        $__pcErrCount = $Error.Count
        $__pcAt = " (line $($__pcStmt.Extent.StartLineNumber))"
        # Mistakes the DSL records itself (a bad chord, an unknown -Before entry) get the file and line too.
        $__pcDslCount = $__pcKeys.errors.Count
        try {
            . ([scriptblock]::Create($__pcStmt.Extent.Text))
            for ($__pcI = $Error.Count - $__pcErrCount - 1; $__pcI -ge 0; $__pcI--) {
                __pcAddError "${__pcLeaf}: $($Error[$__pcI].Exception.Message)$__pcAt" $Error[$__pcI].Exception
            }
        }
        catch { __pcAddError "${__pcLeaf}: $($_.Exception.Message)$__pcAt" $_.Exception }
        for ($__pcI = $__pcDslCount; $__pcI -lt $__pcKeys.errors.Count; $__pcI++) {
            if (-not $__pcKeys.errors[$__pcI].StartsWith("${__pcLeaf}: ")) { $__pcKeys.errors[$__pcI] = "${__pcLeaf}: $($__pcKeys.errors[$__pcI])$__pcAt" }
        }
    }

    foreach ($__pcF in Get-ChildItem function:) {
        if (-not $__pcFnBefore.ContainsKey($__pcF.Name) -or $__pcFnBefore[$__pcF.Name] -ne $__pcF.ScriptBlock) {
            Set-Item -LiteralPath "function:global:$($__pcF.Name)" -Value $__pcF.ScriptBlock
        }
    }
    foreach ($__pcA in Get-Alias -Scope 0 -ErrorAction Ignore) {
        if ($__pcAliasBefore[$__pcA.Name] -ne $__pcA.Definition) {
            try { Set-Alias -Name $__pcA.Name -Value $__pcA.Definition -Scope Global -Force -ErrorAction Stop }
            catch { __pcAddError "${__pcLeaf}: alias $($__pcA.Name): $($_.Exception.Message)" $_.Exception }
        }
    }
    foreach ($__pcD in Get-PSDrive -Scope 0 -ErrorAction Ignore) {
        if ($__pcDriveBefore.Contains($__pcD.Name)) { continue }
        $__pcG = Get-PSDrive -Name $__pcD.Name -Scope Global -ErrorAction Ignore
        # A drive a plugin promoted on an earlier load (__pcPluginDrives) is the plugin's: one with another root or
        # description (a moved folder) replaces it. A drive of that name the user made stays theirs.
        $__pcOurs = $__pcG -and $global:__pcPluginDrives -and $global:__pcPluginDrives.Contains($__pcD.Name)
        if ($__pcOurs -and ($__pcG.Provider.Name -ne $__pcD.Provider.Name -or $__pcG.Root -ne $__pcD.Root -or "$($__pcG.Description)" -ne "$($__pcD.Description)")) {
            Remove-PSDrive -Name $__pcD.Name -Scope Global -Force -ErrorAction Ignore
            $__pcG = Get-PSDrive -Name $__pcD.Name -Scope Global -ErrorAction Ignore
        }
        if (-not $__pcG) {
            try {
                New-PSDrive -Name $__pcD.Name -PSProvider $__pcD.Provider.Name -Root $__pcD.Root -Description ([string]$__pcD.Description) -Scope Global -ErrorAction Stop | Out-Null
                $__pcOurs = $true
            }
            catch { __pcAddError "${__pcLeaf}: drive $($__pcD.Name): $($_.Exception.Message)" $_.Exception }
        }
        # While plugins load, note the drives they made, so one no plugin makes again is removed afterwards.
        if ($__pcOurs -and $null -ne $global:__pcPluginDrivesNow) { [void]$global:__pcPluginDrivesNow.Add($__pcD.Name) }
    }
    if ($__pcKeepVariables) {
        foreach ($__pcV in Get-Variable -Scope 0) {
            if ($__pcV.Name -notlike '__pc*' -and -not $__pcVarBefore.Contains($__pcV.Name)) {
                Set-Variable -Scope Global -Name $__pcV.Name -Value $__pcV.Value
            }
        }
    }
}

# Adds a loading error and the type of its exception (or a type's name), which the app logs without the message.
function global:__pcAddError([string]$Text, $Exception) {
    $__pcKeys.errors.Add($Text)
    $__pcKeys.types[$Text] = if ($Exception -is [string]) { $Exception } else { $Exception.GetType().Name }
}

# The first top-level statement of a file that would leave the loader: exit (ends pwsh), or break / continue
# outside a loop or switch of the file (PowerShell would unwind to the loader's own loop). Inside functions and
# { } script blocks they are fine.
function global:__pcFindUnsafeStatement($Ast) {
    $flow = $Ast.FindAll({
            param($a)
            $a -is [System.Management.Automation.Language.ExitStatementAst] -or
            $a -is [System.Management.Automation.Language.BreakStatementAst] -or
            $a -is [System.Management.Automation.Language.ContinueStatementAst]
        }, $false)
    foreach ($s in $flow) {
        if ($s -is [System.Management.Automation.Language.ExitStatementAst]) { return $s }
        $p = $s.Parent
        $inLoop = $false
        while ($p -and $p -ne $Ast) {
            if ($p -is [System.Management.Automation.Language.LoopStatementAst] -or $p -is [System.Management.Automation.Language.SwitchStatementAst]) { $inLoop = $true; break }
            $p = $p.Parent
        }
        if (-not $inLoop) { return $s }
    }
    $null
}

<#
Loads the plugins whose Status is ok ([PwshCommander.Bridge.Plugins]::Discover): their assemblies, then their
entry script statement by statement, each in a scope of its own. $PcPlugin holds the plugin's PluginInfo (Name,
Version, Dir…) while its entry script runs ($PSScriptRoot is empty there): keep what functions need later in a
$script: variable. Skipped plugins are reported with their reason.
#>
function global:__pcImportPlugins([PwshCommander.Bridge.PluginInfo[]]$Plugins) {
    # Register-PcDrive notes each drive here; plugin drives nobody registered again are dropped afterwards.
    $global:__pcDrivesRegistered = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $global:__pcModulesNow = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    # Other drives plugins create (New-PSDrive in an entry script, promoted to global by $__pcRunStatements).
    $global:__pcPluginDrivesNow = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    try { __pcImportPluginList $Plugins }
    finally {
        if ($global:__pcPluginDrives) {
            foreach ($__pcN in @($global:__pcPluginDrives)) {
                if ($__pcPluginDrivesNow.Contains($__pcN)) { continue }
                $__pcD = Get-PSDrive -Name $__pcN -Scope Global -ErrorAction Ignore
                if ($__pcD -and $__pcD.Provider.Name -ne 'PcScript') { Remove-PSDrive -Name $__pcN -Scope Global -Force -ErrorAction Ignore }
            }
        }
        $global:__pcPluginDrives = $global:__pcPluginDrivesNow
        Remove-Variable -Scope Global -Name __pcPluginDrivesNow -ErrorAction Ignore
        # A module of a plugin that is not loaded now (disabled, removed): drop its drives and unload it, so
        # enabling it again initializes its provider afresh (and its default drives come back).
        if ($global:__pcModuleProviders) {
            foreach ($__pcM in @($global:__pcModuleProviders.Keys)) {
                if ($__pcModulesNow.Contains($__pcM)) { continue }
                foreach ($__pcPn in $global:__pcModuleProviders[$__pcM]) {
                    foreach ($__pcD in @(Get-PSDrive -PSProvider $__pcPn -Scope Global -ErrorAction Ignore)) { Remove-PSDrive -Name $__pcD.Name -Scope Global -Force -ErrorAction Ignore }
                }
                Get-Module | Where-Object { $_.Path -eq $__pcM } | Remove-Module -Force -ErrorAction Ignore
                # Its content stores too (Start-PcJob imports the modules of registered stores).
                [PwshCommander.Bridge.PcContentStores]::Unregister($__pcM)
                $global:__pcModuleProviders.Remove($__pcM)
            }
        }
        Remove-Variable -Scope Global -Name __pcModulesNow -ErrorAction Ignore
        foreach ($__pcD in @(Get-PSDrive -PSProvider PcScript -Scope Global -ErrorAction Ignore)) {
            if (-not $__pcDrivesRegistered.Contains($__pcD.Name)) { Remove-PSDrive -Name $__pcD.Name -Scope Global -Force -ErrorAction Ignore }
        }
        Remove-Variable -Scope Global -Name __pcDrivesRegistered -ErrorAction Ignore
    }
}

function global:__pcImportPluginList([PwshCommander.Bridge.PluginInfo[]]$Plugins) {
    foreach ($__pcP in @($Plugins)) {
        if ($__pcP.Status -eq 'skipped') { $__pcKeys.errors.Add("plugin $($__pcP.Name): $($__pcP.Message)"); continue }
        if ($__pcP.Status -ne 'ok') { continue }
        $__pcOk = $true
        foreach ($__pcA in $__pcP.Assemblies) {
            try { Add-Type -LiteralPath $__pcA -ErrorAction Stop }
            catch { __pcAddError "plugin $($__pcP.Name): $(Split-Path -Leaf $__pcA): $($_.Exception.Message)" $_.Exception; $__pcOk = $false }
        }
        foreach ($__pcMod in $__pcP.Modules) {
            try {
                Import-Module -Name $__pcMod -Global -ErrorAction Stop
                if (-not $global:__pcModuleProviders) { $global:__pcModuleProviders = @{} }
                $global:__pcModuleProviders[$__pcMod] = @(Get-PSProvider | Where-Object { $_.ImplementingType.Assembly.Location -eq $__pcMod } | ForEach-Object Name)
                [void]$__pcModulesNow.Add($__pcMod)
            }
            catch { __pcAddError "plugin $($__pcP.Name): $(Split-Path -Leaf $__pcMod): $($_.Exception.Message)" $_.Exception; $__pcOk = $false }
        }
        if (-not $__pcOk) { continue }
        $global:PcPlugin = $__pcP
        try {
            & {
                param($__pcEntry, $__pcEntryLeaf)
                . $__pcRunStatements $__pcEntry $__pcEntryLeaf $false
            } $__pcP.EntryScript "plugin $($__pcP.Name) ($(Split-Path -Leaf $__pcP.EntryScript))"
        }
        finally { Remove-Variable -Scope Global -Name PcPlugin -ErrorAction SilentlyContinue }
        # Its Markdown describers (#174, API 1.4): only the main session keeps describers; Test-PcPlugin notes them.
        if (-not $global:__pcPool) {
            $__pcTesting = $null -ne $global:__pcTestDescribers
            $__pcR = [PwshCommander.Bridge.PcDescribers]::LoadFolder((Join-Path $__pcP.Dir 'describers'), "plugin $($__pcP.Name)", $__pcP.Version, -not $__pcTesting)
            foreach ($__pcE in $__pcR.Errors) { $__pcKeys.errors.Add("plugin $($__pcP.Name): $__pcE") }
            if ($__pcTesting) { foreach ($__pcN in $__pcR.Names) { $global:__pcTestDescribers.Add($__pcN) } }
        }
    }
}
