// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// The agent's read-only lookups, in the background lane (the Lister's pool): find (Find-PcItem), a command's
/// help, and the syntax of pwshCommander's own commands for the system prompt. None touches the main runspace.
/// </summary>
internal static class AgentOps
{
    public const int DefaultMaxHits = 200;
    public const int MaxHits = 1000;
    public const int MaxHelpChars = 20_000;
    public const int MaxErrorField = 4_000;

    /// <summary>Functions of init.ps1 and helpers.ps1 that the agent may use, besides the module's cmdlets.</summary>
    private static readonly string[] ScriptFunctions = ["Start-PcJob", "Remove-ItemToRecycleBin"];

    private const string HelpScript = """
        param($n)
        $c = Get-Command -Name $n -CommandType Cmdlet, Function, Alias -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $c) { throw "Command not found: $n" }
        if ($c.CommandType -eq 'Alias' -and $c.ResolvedCommand) { $c = $c.ResolvedCommand }
        $syntax = (Get-Command -Name $c.Name -Syntax -ErrorAction SilentlyContinue | Out-String -Width 120).Trim()
        $help = try { (Get-Help -Name $c.Name -Full -ErrorAction Stop | Out-String -Width 120).Trim() } catch { '' }
        [pscustomobject]@{ Name = $c.Name; Kind = "$($c.CommandType)"; Text = "$syntax`n`n$help".Trim() }
        """;

    // The functions are defined from their source (init.ps1 and helpers.ps1 next to the dll) only to format
    // their syntax; they never run in the pool.
    private const string CapsScript = """
        param($dir, $cmdlets, $functions)
        foreach ($f in 'init.ps1', 'helpers.ps1') {
            $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $dir $f), [ref]$null, [ref]$null)
            $defs = $ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)
            foreach ($d in $defs) {
                if (($d.Name -replace '^global:', '') -in $functions) { . ([scriptblock]::Create($d.Extent.Text)) }
            }
        }
        foreach ($n in @($cmdlets) + @($functions)) {
            $s = (Get-Command -Name $n -Syntax -ErrorAction SilentlyContinue | Out-String -Width 400).Trim()
            if ($s) { $s -replace ' \[<CommonParameters>\]', '' }
        }
        """;

    /// <summary>
    /// Runs in a runspace of its own, disposed afterwards: modules Get-Command/Get-Help load, and the functions
    /// CapsScript defines, never reach the pool that lists the panels. The user's execution policy applies.
    /// </summary>
    private static System.Collections.ObjectModel.Collection<PSObject> Isolated(Action<PowerShell> build)
    {
        var iss = System.Management.Automation.Runspaces.InitialSessionState.CreateDefault2();
        foreach (var (n, t) in Cmdlets()) iss.Commands.Add(new System.Management.Automation.Runspaces.SessionStateCmdletEntry(n, t, null));
        using var rs = System.Management.Automation.Runspaces.RunspaceFactory.CreateRunspace(iss);
        rs.Open();
        using var ps = PowerShell.Create();
        ps.Runspace = rs;
        build(ps);
        var result = ps.Invoke();
        if (ps.HadErrors && result.Count == 0 && ps.Streams.Error.Count > 0) throw ps.Streams.Error[0].Exception;
        return result;
    }

    public const int MaxScriptChars = 20_000;

    /// <summary>Parse errors, and the analyzer's findings when PSScriptAnalyzer is installed.</summary>
    public static object CheckScript(string script)
    {
        if (script.Length > MaxScriptChars) throw new ArgumentException($"the script is longer than {MaxScriptChars} characters");
        var ast = System.Management.Automation.Language.Parser.ParseInput(script, out _, out var parseErrors);
        var tags = Tags(ast);
        var errors = parseErrors.Select(e => Issue(e.Extent.StartLineNumber, e.Extent.StartColumnNumber, e.Message, null)).ToList();
        var warnings = new List<object>();
        var analyzer = false;
        // A script that does not parse gets no analysis: the parse errors say what to fix.
        // The records' Line/Column are script properties ($this.Extent…), which cannot run on this thread: the
        // .NET object's own properties are read instead. A failure leaves the check parse-only.
        if (errors.Count == 0 && Analyzer.Run(script) is { } records)
        {
            try
            {
                var found = new List<(string severity, object issue)>();
                foreach (var r in records)
                {
                    var o = r.BaseObject;
                    var t = o.GetType();
                    var extent = t.GetProperty("Extent")?.GetValue(o) as System.Management.Automation.Language.IScriptExtent;
                    found.Add((t.GetProperty("Severity")?.GetValue(o)?.ToString() ?? "", Issue(
                        extent?.StartLineNumber ?? 0,
                        extent?.StartColumnNumber ?? 0,
                        t.GetProperty("Message")?.GetValue(o) as string ?? "",
                        t.GetProperty("RuleName")?.GetValue(o) as string)));
                }
                foreach (var (severity, issue) in found)
                {
                    if (severity is "Error" or "ParseError") errors.Add(issue);
                    else if (severity == "Warning") warnings.Add(issue);
                }
                analyzer = true;
            }
            catch (Exception)
            {
                analyzer = false;
            }
        }
        return new { errors, warnings, analyzer, tags };
    }

    private static readonly Dictionary<string, string> Aliases = new(StringComparer.OrdinalIgnoreCase)
    {
        ["rm"] = "Remove-Item", ["del"] = "Remove-Item", ["erase"] = "Remove-Item", ["ri"] = "Remove-Item",
        ["rd"] = "Remove-Item", ["rmdir"] = "Remove-Item", ["clc"] = "Clear-Content", ["cli"] = "Clear-Item",
        ["sc"] = "Set-Content", ["kill"] = "Stop-Process", ["spps"] = "Stop-Process", ["spsv"] = "Stop-Service",
        ["saps"] = "Start-Process", ["start"] = "Start-Process",
    };
    private static readonly HashSet<string> DeleteCommands = new(StringComparer.OrdinalIgnoreCase)
        { "Clear-Content", "Clear-Item", "Clear-RecycleBin", "Format-Volume", "Clear-Disk" };
    private static readonly HashSet<string> SystemCommands = new(StringComparer.OrdinalIgnoreCase)
    {
        "Stop-Process", "Stop-Service", "Restart-Service", "Set-Service", "Restart-Computer", "Stop-Computer",
        "Set-ExecutionPolicy", "Format-Volume", "Clear-Disk", "Initialize-Disk", "Set-Disk",
    };
    private static readonly HashSet<string> NativeDeletes = new(StringComparer.OrdinalIgnoreCase) { "del", "erase", "rd", "rmdir", "format" };

    private static bool IsParam(System.Management.Automation.Language.CommandParameterAst p, string full, int minLength) =>
        p.ParameterName.Length >= minLength && full.StartsWith(p.ParameterName, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Hints for the card, read from the syntax tree (aliases resolved; .NET Delete calls; cmd's del/rd): deletes,
    /// force, recursive (on a delete), admin, overwrites (Set-Content, Out-File, &gt; redirection), system.
    /// </summary>
    private static List<string> Tags(System.Management.Automation.Language.ScriptBlockAst ast)
    {
        bool deletes = false, force = false, recursive = false, admin = false, overwrites = false, system = false;
        foreach (var node in ast.FindAll(_ => true, true))
        {
            switch (node)
            {
                case System.Management.Automation.Language.CommandAst c:
                {
                    var raw = c.GetCommandName() ?? "";
                    var name = Aliases.TryGetValue(raw, out var real) ? real : raw;
                    var args = c.CommandElements.Skip(1).ToList();
                    var parameters = args.OfType<System.Management.Automation.Language.CommandParameterAst>().ToList();
                    var words = args.OfType<System.Management.Automation.Language.StringConstantExpressionAst>().Select(s => s.Value).ToList();
                    var del = name.StartsWith("Remove-", StringComparison.OrdinalIgnoreCase) || DeleteCommands.Contains(name)
                        || (name.Equals("cmd", StringComparison.OrdinalIgnoreCase) || name.Equals("cmd.exe", StringComparison.OrdinalIgnoreCase))
                            && words.Any(NativeDeletes.Contains);
                    deletes |= del;
                    if (parameters.Any(p => IsParam(p, "Force", 2))) force = true;
                    if (del && parameters.Any(p => IsParam(p, "Recurse", 1))) recursive = true;
                    if (name.Equals("Invoke-PcAdmin", StringComparison.OrdinalIgnoreCase)
                        || name.Equals("Start-Process", StringComparison.OrdinalIgnoreCase) && words.Any(w => w.Equals("RunAs", StringComparison.OrdinalIgnoreCase)))
                        admin = true;
                    if (name.Equals("Set-Content", StringComparison.OrdinalIgnoreCase)
                        || name.Equals("Out-File", StringComparison.OrdinalIgnoreCase) && !parameters.Any(p => IsParam(p, "Append", 1)))
                        overwrites = true;
                    if (SystemCommands.Contains(name)) system = true;
                    break;
                }
                case System.Management.Automation.Language.InvokeMemberExpressionAst m
                    when m.Member is System.Management.Automation.Language.StringConstantExpressionAst { Value: var member }
                        && member.Equals("Delete", StringComparison.OrdinalIgnoreCase):
                    deletes = true;
                    break;
                case System.Management.Automation.Language.FileRedirectionAst r when !r.Append:
                    overwrites = true;
                    break;
            }
        }
        var tags = new List<string>();
        if (deletes) tags.Add("deletes");
        if (force) tags.Add("force");
        if (recursive) tags.Add("recursive");
        if (admin) tags.Add("admin");
        if (overwrites) tags.Add("overwrites");
        if (system) tags.Add("system");
        return tags;
    }

    private static object Issue(int line, int column, string message, string? rule) =>
        rule is null ? new { line, column, message } : new { line, column, message, rule };

    /// <summary>
    /// PSScriptAnalyzer in a runspace of its own (never the listing pool), opened on first use and kept, one
    /// check at a time. Without the module, Run returns null (the check is parse-only).
    /// </summary>
    private static class Analyzer
    {
        private static readonly object Lock = new();
        private static System.Management.Automation.Runspaces.Runspace? _rs;
        private static bool? _available;

        private const string Script = """
            param($s)
            $settings = @{ IncludeRules = @(
                'PSAvoidUsingCmdletAliases', 'PSAvoidUsingPositionalParameters', 'PSAvoidUsingInvokeExpression',
                'PSAvoidUsingPlainTextForPassword', 'PSAvoidUsingConvertToSecureStringWithPlainText', 'PSAvoidGlobalVars',
                'PSAvoidUsingEmptyCatchBlock', 'PSUseApprovedVerbs', 'PSAvoidUsingWMICmdlet', 'PSUseDeclaredVarsMoreThanAssignments') }
            Invoke-ScriptAnalyzer -ScriptDefinition $s -Settings $settings
            """;

        /// <summary>An analysis that runs longer is stopped (its runspace dropped): the check is then parse-only.</summary>
        private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(15);

        public static System.Collections.ObjectModel.Collection<PSObject>? Run(string script)
        {
            // Busy with another check: this one is parse-only rather than queued behind it.
            if (!System.Threading.Monitor.TryEnter(Lock)) return null;
            try
            {
                if (_available == false) return null;
                if (_rs is null)
                {
                    var rs = System.Management.Automation.Runspaces.RunspaceFactory.CreateRunspace(
                        System.Management.Automation.Runspaces.InitialSessionState.CreateDefault2());
                    rs.Open();
                    using (var probe = PowerShell.Create())
                    {
                        probe.Runspace = rs;
                        probe.AddScript("if (Get-Module -ListAvailable PSScriptAnalyzer) { Import-Module PSScriptAnalyzer -ErrorAction Stop; $true } else { $false }");
                        bool? found;
                        // A failed import is tried again next time; only a missing module is final.
                        try { found = probe.Invoke().FirstOrDefault()?.BaseObject is true; } catch { found = null; }
                        if (found == false) _available = false;
                        if (found != true) { rs.Dispose(); return null; }
                        _available = true;
                    }
                    _rs = rs;
                }
                using var ps = PowerShell.Create();
                ps.Runspace = _rs;
                ps.AddScript(Script).AddArgument(script);
                var output = new PSDataCollection<PSObject>();
                var run = ps.BeginInvoke<PSObject, PSObject>(null, output);
                if (!run.AsyncWaitHandle.WaitOne(Timeout))
                {
                    ps.Stop();
                    _rs.Dispose();
                    _rs = null;
                    return null;
                }
                ps.EndInvoke(run);
                return new System.Collections.ObjectModel.Collection<PSObject>(output.ToList());
            }
            finally
            {
                System.Threading.Monitor.Exit(Lock);
            }
        }
    }

    private static string? _caps;
    private static readonly object CapsLock = new();

    /// <summary>The bridge module's cmdlet names (Copy-PcItem…), from their [Cmdlet] attributes.</summary>
    public static IEnumerable<(string Name, Type Type)> Cmdlets() =>
        typeof(AgentOps).Assembly.GetTypes()
            .Select(t => (t, a: (CmdletAttribute?)Attribute.GetCustomAttribute(t, typeof(CmdletAttribute))))
            .Where(x => x.a is not null)
            .Select(x => ($"{x.a!.VerbName}-{x.a.NounName}", x.t))
            .OrderBy(x => x.Item1, StringComparer.OrdinalIgnoreCase);

    public static object Find(Lister lister, JsonElement m)
    {
        if (!m.TryGetProperty("paths", out var pathsEl) || pathsEl.ValueKind != JsonValueKind.Array)
            throw new ArgumentException("missing field 'paths'");
        var paths = Strings(pathsEl);
        if (paths.Length == 0) throw new ArgumentException("paths is empty");
        var max = Math.Clamp(Int(m, "max") ?? DefaultMaxHits, 1, MaxHits);
        var timeout = TimeSpan.FromMilliseconds(Math.Clamp(Int(m, "timeoutMs") ?? 100_000, 100, 110_000));
        var result = lister.Invoke(ps =>
        {
            ps.AddCommand("Find-PcItem").AddParameter("Path", paths);
            if (m.TryGetProperty("names", out var n) && n.ValueKind == JsonValueKind.Array && n.GetArrayLength() > 0)
                ps.AddParameter("Name", Strings(n));
            if (m.TryGetProperty("exclude", out var x) && x.ValueKind == JsonValueKind.Array && x.GetArrayLength() > 0)
                ps.AddParameter("Exclude", Strings(x));
            if (Int(m, "depth") is { } depth) ps.AddParameter("Depth", depth);
            if (m.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String && t.GetString() is { Length: > 0 } text)
                ps.AddParameter("Text", text);
            foreach (var (field, param) in new[]
            {
                ("regex", "Regex"), ("textRegex", "TextRegex"), ("caseSensitive", "CaseSensitive"), ("wholeWord", "WholeWord"),
                ("notContaining", "NotContaining"), ("archives", "SearchArchive"), ("files", "File"), ("dirs", "Directory"),
            })
            {
                if (m.TryGetProperty(field, out var b) && b.ValueKind == JsonValueKind.True) ps.AddParameter(param, true);
            }
            ps.AddCommand("Select-Object").AddParameter("First", max + 1);
        }, timeout);
        var items = new List<object>(Math.Min(result.Count, max));
        foreach (var o in result.Take(max)) if (Hit(o) is { } h) items.Add(h);
        return new { items, more = result.Count > max };
    }

    private static object? Hit(PSObject o)
    {
        static long Ms(DateTime t) => t == default ? 0 : new DateTimeOffset(t.ToUniversalTime()).ToUnixTimeMilliseconds();
        switch (o.BaseObject)
        {
            case FileInfo f: return new { p = f.FullName, d = false, s = f.Length, m = Ms(f.LastWriteTimeUtc) };
            case DirectoryInfo d: return new { p = d.FullName, d = true, s = -1L, m = Ms(d.LastWriteTimeUtc) };
        }
        if (o.Properties["FullName"]?.Value is not string full) return null;
        var dir = o.Properties["Mode"]?.Value is string mode && mode.StartsWith('d');
        var len = o.Properties["Length"]?.Value is long l ? l : -1L;
        var time = o.Properties["LastWriteTime"]?.Value is DateTime w ? Ms(w) : 0;
        return new { p = full, d = dir, s = dir ? -1L : len, m = time };
    }

    /// <summary>A command name: no path, drive, wildcard or script file (those could run or load other code).</summary>
    private static readonly System.Text.RegularExpressions.Regex CommandName = new(@"^[\w-]+$");

    public static object Help(string name)
    {
        name = name.Trim();
        if (!CommandName.IsMatch(name)) throw new ArgumentException($"'{name}' is not a command name");
        var r = Isolated(ps => ps.AddScript(HelpScript).AddArgument(name));
        if (r.Count == 0) throw new InvalidOperationException("Command not found: " + name);
        var text = r[0].Properties["Text"].Value as string ?? "";
        if (text.Length > MaxHelpChars) text = text[..MaxHelpChars] + $"\n… [truncated {text.Length - MaxHelpChars} chars]";
        return new { name = r[0].Properties["Name"].Value as string ?? name, kind = r[0].Properties["Kind"].Value as string ?? "", text };
    }

    public static object Caps()
    {
        lock (CapsLock)
        {
            if (_caps is null)
            {
                var dir = Path.GetDirectoryName(typeof(AgentOps).Assembly.Location)!;
                var names = Cmdlets().Select(c => c.Name).ToArray();
                var r = Isolated(ps => ps.AddScript(CapsScript).AddArgument(dir).AddArgument(names).AddArgument(ScriptFunctions));
                _caps = string.Join("\n", r.Select(o => o.BaseObject as string).Where(s => !string.IsNullOrEmpty(s)));
            }
            return new { cmdlets = _caps };
        }
    }

    /// <summary>
    /// The newest error of the command that just ended, or null when it succeeded or nothing ran (an empty line).
    /// errors: $global:Error, newest first; marker: $Error[0] before the command ran.
    /// </summary>
    internal static object? LastError(bool success, bool ran, IList? errors, object? marker, string? line, int exitCode)
    {
        if (success || !ran) return null;
        if (errors is not null)
        {
            foreach (var e in errors)
            {
                if (marker is not null && ReferenceEquals(e, marker)) break;
                if (Record(e) is { } rec) return FromRecord(rec, line);
            }
        }
        // A native program's exit code, or a failure that left no error record.
        var message = exitCode != 0 ? $"The command failed (exit code {exitCode})." : "The command failed.";
        return new { message, type = "", category = "", id = "", line = Cut(line), position = "", stack = "" };
    }

    private static ErrorRecord? Record(object? e) => (e is PSObject p ? p.BaseObject : e) switch
    {
        ErrorRecord r => r,
        IContainsErrorRecord c => c.ErrorRecord,
        Exception ex => new ErrorRecord(ex, ex.GetType().Name, ErrorCategory.NotSpecified, null),
        _ => null,
    };

    private static object FromRecord(ErrorRecord r, string? line) => new
    {
        message = Cut(r.ErrorDetails?.Message is { Length: > 0 } d ? d : r.Exception?.Message),
        type = r.Exception?.GetType().FullName ?? "",
        category = Cut(r.CategoryInfo?.ToString()),
        id = Cut(r.FullyQualifiedErrorId),
        line = Cut(r.InvocationInfo?.Line is { Length: > 0 } l ? l : line),
        position = Cut(r.InvocationInfo?.PositionMessage),
        stack = Cut(r.ScriptStackTrace),
    };

    private static string Cut(string? s) =>
        s is null ? "" : s.Length > MaxErrorField ? s[..MaxErrorField] + "…" : s;

    private static string[] Strings(JsonElement a) =>
        a.EnumerateArray().Select(e => e.ValueKind == JsonValueKind.String ? e.GetString()! : throw new ArgumentException("expected strings")).ToArray();

    private static int? Int(JsonElement m, string name) =>
        !m.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null ? null
        : v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var i) ? i
        : throw new ArgumentException($"field '{name}' must be an integer");
}
