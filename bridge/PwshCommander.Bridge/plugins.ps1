# pwshCommander: statement-by-statement loader for keys.ps1 and plugins, and the plugin loader.
# Dot-sourced by init.ps1 (the main session), pool.ps1 (every listing runspace) and the administrator helper,
# after dsl.ps1. Errors go to $__pcKeys.errors (Reset-PcKeys creates it).

<#
Runs a script file statement by statement in this function's scope: one bad statement (a typo, a throw, an
error it writes) is reported as "<Leaf>: <message> (line N)" and the rest still runs. Functions the file
defines and variables it creates are then promoted to the global scope, where key bindings, listings and
the user's commands find them. Names of this function's own variables start with __pc, which are never
promoted.
#>
function global:Invoke-PcStatements([string]$__pcPath, [string]$__pcLeaf) {
    $__pcTokens = $null; $__pcParseErrors = $null
    $__pcAst = [System.Management.Automation.Language.Parser]::ParseFile($__pcPath, [ref]$__pcTokens, [ref]$__pcParseErrors)
    if ($__pcParseErrors) {
        foreach ($__pcE in $__pcParseErrors) { $__pcKeys.errors.Add("${__pcLeaf}: $($__pcE.Message) (line $($__pcE.Extent.StartLineNumber))") }
        return
    }
    $__pcFnBefore = @{}
    foreach ($__pcF in Get-ChildItem function:) { $__pcFnBefore[$__pcF.Name] = $__pcF.ScriptBlock }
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
                $__pcKeys.errors.Add("${__pcLeaf}: $($Error[$__pcI].Exception.Message)$__pcAt")
            }
        }
        catch { $__pcKeys.errors.Add("${__pcLeaf}: $($_.Exception.Message)$__pcAt") }
        for ($__pcI = $__pcDslCount; $__pcI -lt $__pcKeys.errors.Count; $__pcI++) {
            if (-not $__pcKeys.errors[$__pcI].StartsWith("${__pcLeaf}: ")) { $__pcKeys.errors[$__pcI] = "${__pcLeaf}: $($__pcKeys.errors[$__pcI])$__pcAt" }
        }
    }

    foreach ($__pcF in Get-ChildItem function:) {
        if (-not $__pcFnBefore.ContainsKey($__pcF.Name) -or $__pcFnBefore[$__pcF.Name] -ne $__pcF.ScriptBlock) {
            Set-Item -LiteralPath "function:global:$($__pcF.Name)" -Value $__pcF.ScriptBlock
        }
    }
    foreach ($__pcV in Get-Variable -Scope 0) {
        if ($__pcV.Name -notlike '__pc*' -and -not $__pcVarBefore.Contains($__pcV.Name)) {
            Set-Variable -Scope Global -Name $__pcV.Name -Value $__pcV.Value
        }
    }
}

<#
Loads the plugins whose Status is ok ([PwshCommander.Bridge.Plugins]::Discover): their assemblies, then their
entry script statement by statement. $PcPlugin holds the plugin's PluginInfo (Name, Version, Dir…) while its
entry script runs ($PSScriptRoot is empty there). Skipped plugins are reported with their reason.
#>
function global:Import-PcPlugins([PwshCommander.Bridge.PluginInfo[]]$Plugins) {
    foreach ($__pcP in @($Plugins)) {
        if ($__pcP.Status -eq 'skipped') { $__pcKeys.errors.Add("plugin $($__pcP.Name): $($__pcP.Message)"); continue }
        if ($__pcP.Status -ne 'ok') { continue }
        $__pcOk = $true
        foreach ($__pcA in $__pcP.Assemblies) {
            try { Add-Type -LiteralPath $__pcA -ErrorAction Stop }
            catch { $__pcKeys.errors.Add("plugin $($__pcP.Name): $(Split-Path -Leaf $__pcA): $($_.Exception.Message)"); $__pcOk = $false }
        }
        if (-not $__pcOk) { continue }
        $global:PcPlugin = $__pcP
        try { Invoke-PcStatements $__pcP.EntryScript "plugin $($__pcP.Name) ($(Split-Path -Leaf $__pcP.EntryScript))" }
        finally { Remove-Variable -Scope Global -Name PcPlugin -ErrorAction SilentlyContinue }
    }
}
