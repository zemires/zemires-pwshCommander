// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;
using System.Management.Automation.Runspaces;

namespace PwshCommander.Bridge;

/// <summary>What Test-PcPlugin found: the plugin's problems and what it adds.</summary>
public sealed record PluginTestResult(
    string Name,
    string Version,
    string Path,
    string Status,
    string[] Problems,
    string[] Keys,
    string[] Commands,
    string[] MenuItems,
    string[] ToolbarItems,
    string[] Drives,
    string[] Columns,
    string[] HotlistItems,
    string[] Providers,
    string[] Describers,
    string[] Decorations,
    string[] Colors);

/// <summary>
/// Test-PcPlugin [-Path] &lt;folder&gt;: checks a plugin as the app would load it, in a runspace of its own (like a
/// listing runspace, without the user's session or the other plugins): the manifest checks of discovery, then its
/// entry script through the same loader. Problems are listed in the result and written as warnings. Events the
/// plugin sends while loading (New-PcSession, Show-PcList…) are reported instead of reaching the app, and its drives
/// and columns stay in that runspace.
/// </summary>
[Cmdlet(VerbsDiagnostic.Test, "PcPlugin")]
[OutputType(typeof(PluginTestResult))]
public sealed class TestPluginCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("FullName", "PSPath")]
    public string Path { get; set; } = "";

    private const string LoadScript = """
        param($info, $bridge)
        $global:__pcTestColumns = [System.Collections.Generic.List[string]]::new()
        $global:__pcTestDescribers = [System.Collections.Generic.List[string]]::new()
        $global:__pcTestDecorations = [System.Collections.Generic.List[string]]::new()
        . (Join-Path $bridge 'dsl.ps1')
        . (Join-Path $bridge 'plugins.ps1')
        __pcResetKeys
        # As in the app, plugins load after the default key mappings: -Before/-After may name a default entry.
        $default = [IO.Path]::GetFullPath((Join-Path $bridge '..\keys.ps1'))
        if (Test-Path -LiteralPath $default) { . $__pcRunStatements $default 'keys.ps1 (default)' $true }
        $__pcKeys.errors.Clear()
        # Only what the plugin adds or replaces is reported: entries the default set did not have as they are.
        $was = @{}
        foreach ($list in 'keys', 'commands', 'menu', 'toolbar', 'hotlist', 'colors') {
            $was[$list] = [Collections.Generic.HashSet[string]]::new([string[]]@($__pcKeys[$list] | ForEach-Object { $_ | ConvertTo-Json -Compress -Depth 5 }))
        }
        __pcImportPlugins @($info)
        $Error.Clear()
        function __pcAdded($list, $field) {
            foreach ($e in $__pcKeys[$list]) {
                if ($e['separator'] -or $e['remove'] -or $was[$list].Contains(($e | ConvertTo-Json -Compress -Depth 5))) { continue }
                [string]$e[$field]
            }
        }
        [pscustomobject]@{
            Errors   = @($__pcKeys.errors)
            Keys     = @(__pcAdded keys chord)
            Commands = @(__pcAdded commands name)
            Menu     = @(__pcAdded menu title)
            Toolbar  = @(__pcAdded toolbar title)
            Hotlist  = @(__pcAdded hotlist title)
            Colors   = @(__pcAdded colors label)
            Drives   = @(Get-PSDrive -PSProvider PcScript -ErrorAction Ignore | ForEach-Object Name)
            Columns  = @($__pcTestColumns)
            Describers = @($__pcTestDescribers)
            Decorations = @($__pcTestDecorations)
            Providers = @(Get-PSProvider | Where-Object { $m = $_.ImplementingType.Assembly.Location; $info.Modules | Where-Object { $_ -eq $m } } | ForEach-Object Name)
        }
        """;

    private PowerShell? _ps;

    /// <summary>Ctrl+C stops the plugin's loading too (a top-level statement may block).</summary>
    protected override void StopProcessing() => Volatile.Read(ref _ps)?.Stop();

    protected override void ProcessRecord()
    {
        var dir = GetUnresolvedProviderPathFromPSPath(Path);
        if (!Directory.Exists(dir) || !File.Exists(System.IO.Path.Combine(dir, "plugin.psd1")))
            ThrowTerminatingError(new ErrorRecord(new DirectoryNotFoundException($"Test-PcPlugin: {dir}: plugin.psd1 not found."),
                "PcPluginNotFound", ErrorCategory.ObjectNotFound, Path));
        var info = Plugins.Inspect(dir, Environment.GetEnvironmentVariable("PWSHCMD_VERSION"));
        PluginTestResult result;
        if (info.Status != "ok") result = Result(info, [info.Message ?? info.Status]);
        else
        {
            // A runspace of its own, opened and closed here on the pipeline thread: never the user's session.
            using var rs = RunspaceFactory.CreateRunspace(Lister.NewSessionState());
            rs.Open();
            var sent = new List<string>();
            Engine.Testing[rs.InstanceId] = sent;
            try
            {
                using var ps = PowerShell.Create();
                ps.Runspace = rs;
                Volatile.Write(ref _ps, ps);
                if (Stopping) return;
                var bridge = System.IO.Path.GetDirectoryName(typeof(TestPluginCmdlet).Assembly.Location)!;
                ps.AddScript(LoadScript).AddArgument(info).AddArgument(bridge);
                var r = ps.Invoke().FirstOrDefault();
                var problems = Strings(r, "Errors").ToList();
                lock (sent)
                    problems.AddRange(sent.Distinct().Select(t =>
                        $"plugin {info.Name}: sends '{t}' to the app while loading; call it from a function, a command or a key."));
                if (r is null && ps.Streams.Error.Count > 0) problems.Add(ps.Streams.Error[0].Exception.Message);
                result = Result(info, problems.ToArray()) with
                {
                    Keys = Strings(r, "Keys"),
                    Commands = Strings(r, "Commands"),
                    MenuItems = Strings(r, "Menu"),
                    ToolbarItems = Strings(r, "Toolbar"),
                    Drives = Strings(r, "Drives"),
                    Columns = Strings(r, "Columns"),
                    HotlistItems = Strings(r, "Hotlist"),
                    Providers = Strings(r, "Providers"),
                    Describers = Strings(r, "Describers"),
                    Decorations = Strings(r, "Decorations"),
                    Colors = Strings(r, "Colors"),
                };
            }
            finally
            {
                Volatile.Write(ref _ps, null);
                Engine.Testing.TryRemove(rs.InstanceId, out _);
            }
        }
        foreach (var p in result.Problems) WriteWarning(p);
        if (info.Status == "ok" && info.Assemblies.Length + info.Modules.Length > 0)
            WriteWarning($"plugin {info.Name}: {string.Join(", ", info.Assemblies.Concat(info.Modules).Select(System.IO.Path.GetFileName))} stay loaded in this pwsh until it exits: " +
                         "a copy of the plugin elsewhere cannot load them here (Reload plugins skips it), and a rebuilt one is not loaded again. " +
                         "Check plugins with assemblies in a new terminal tab (New-PcSession) or in a pwsh outside the app.");
        WriteObject(result);
    }

    private static PluginTestResult Result(PluginInfo info, string[] problems) =>
        new(info.Name, info.Version, info.Dir, info.Status == "ok" ? "ok" : "skipped", problems, [], [], [], [], [], [], [], [], [], [], []);

    private static string[] Strings(PSObject? o, string name) =>
        o?.Properties[name]?.Value is { } v
            ? ((v is PSObject p ? p.BaseObject : v) is IEnumerable e and not string
                ? e.Cast<object?>().Select(x => x?.ToString() ?? "").ToArray()
                : [v.ToString() ?? ""])
            : [];
}
