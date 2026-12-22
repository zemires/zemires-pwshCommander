// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// A folder info (Register-PcFolderInfo, API 1.7): <see cref="Test"/> (param($Folder) → true/false) runs during the
/// listing and gives the folder <see cref="Tags"/>; <see cref="Folder"/> (param($Folder) → @{Tags; Status; Title})
/// runs after it. Scriptblocks as text, run in the listing pool.
/// </summary>
public sealed record PcFolderInfoDef(string Name, string[] Providers, string[] Paths, string[] Tags, string? Test, string? Folder);

/// <summary>
/// A colour rule (Register-PcColor, #197): per item (param($Item) → style) or per folder (param($Folder, $Names) →
/// name → style), after the listing; only in folders with all <see cref="Tags"/>.
/// </summary>
public sealed record PcColorDef(string Name, string[] Providers, string[] Paths, string[] Tags, string Script, bool PerItem);

/// <summary>
/// Colour rules and folder infos of this process, loaded with the columns (<see cref="PcColumns.Begin"/>/<see
/// cref="PcColumns.Commit"/>), so a reload of the plugins replaces them all.
/// </summary>
public static class PcDecorations
{
    /// <summary>The -Test blocks of one listing together stop after this long (counted false).</summary>
    public static readonly TimeSpan TestBudget = TimeSpan.FromMilliseconds(200);
    /// <summary>The deferred work of one listing stops after this long (what came so far is sent).</summary>
    public static readonly TimeSpan Budget = TimeSpan.FromSeconds(10);
    public const int MaxStatus = 60;
    public const int MaxTags = 16;

    private static readonly object Lock = new();
    private static (IReadOnlyList<PcFolderInfoDef> Infos, IReadOnlyList<PcColorDef> Colors) _current = ([], []);
    private static (List<PcFolderInfoDef> Infos, List<PcColorDef> Colors)? _pending;

    internal static void Begin()
    {
        lock (Lock) _pending = ([], []);
    }

    internal static void Commit()
    {
        lock (Lock)
        {
            if (_pending is not { } p) return;
            _current = (p.Infos, p.Colors);
            _pending = null;
        }
    }

    internal static void Register(PcFolderInfoDef def) => Update(l => Upsert(l.Infos, def, d => d.Name));

    internal static void Register(PcColorDef def) => Update(l => Upsert(l.Colors, def, d => d.Name));

    private static void Update(Action<(List<PcFolderInfoDef> Infos, List<PcColorDef> Colors)> change)
    {
        lock (Lock)
        {
            if (_pending is { } p) change(p);
            else
            {
                var next = (new List<PcFolderInfoDef>(_current.Infos), new List<PcColorDef>(_current.Colors));
                change(next);
                _current = (next.Item1, next.Item2);
            }
        }
    }

    private static void Upsert<T>(List<T> list, T def, Func<T, string> name)
    {
        var i = list.FindIndex(x => string.Equals(name(x), name(def), StringComparison.OrdinalIgnoreCase));
        if (i >= 0) list[i] = def;
        else list.Add(def);
    }

    /// <summary>Tags as given: trimmed, lower case, no empty ones, each once.</summary>
    internal static string[] CleanTags(IEnumerable<string>? tags) =>
        (tags ?? []).Select(t => t?.Trim().ToLowerInvariant() ?? "").Where(t => t.Length > 0).Distinct().ToArray();

    internal static IReadOnlyList<PcFolderInfoDef> Infos(string provider, List<string> folders) =>
        _current.Infos.Where(i => PcColumns.Applies(i.Providers, i.Paths, null, provider, folders, null)).ToList();

    internal static IReadOnlyList<PcColorDef> Colors(string provider, List<string> folders, IReadOnlyCollection<string> tags) =>
        _current.Colors.Where(c => PcColumns.Applies(c.Providers, c.Paths, c.Tags, provider, folders, tags)).ToList();

    /// <summary>Runs the -Test blocks: one output object per test that answered (<c>I</c>, <c>V</c> or <c>E</c>).</summary>
    internal const string TestScript = """
        param($folder, $scripts)
        if ($null -eq $global:__pcBlocks) { $global:__pcBlocks = @{} }
        for ($i = 0; $i -lt $scripts.Count; $i++) {
            try {
                $sb = $global:__pcBlocks[$scripts[$i]]
                if (-not $sb) { $sb = $global:__pcBlocks[$scripts[$i]] = [scriptblock]::Create($scripts[$i]) }
                $r = & $sb $folder
                [pscustomobject]@{ I = $i; V = [System.Management.Automation.LanguagePrimitives]::IsTrue($r) }
            }
            catch { [pscustomobject]@{ I = $i; E = $_.Exception.Message } }
        }
        """;

    /// <summary>
    /// The deferred work of one listing: folder blocks (<c>K</c> col, color or info; <c>X</c> their index) and item
    /// colour blocks (<c>K</c> item, <c>X</c>, <c>I</c> the item's index), each result as it comes, so a job stopped
    /// at the budget sends what it has; errors as <c>E</c> (an item block's first only).
    /// </summary>
    internal const string DecorateScript = """
        param($folder, $names, $items, $folderJobs, $itemJobs, $max)
        if ($null -eq $global:__pcBlocks) { $global:__pcBlocks = @{} }
        function __pcBlockOf([string]$text) {
            $sb = $global:__pcBlocks[$text]
            if (-not $sb) { $sb = $global:__pcBlocks[$text] = [scriptblock]::Create($text) }
            $sb
        }
        foreach ($j in $folderJobs) {
            try {
                $sb = __pcBlockOf $j[2]
                $r = @(if ($j[0] -eq 'info') { & $sb $folder } else { & $sb $folder $names })
                [pscustomobject]@{ K = $j[0]; X = $j[1]; V = $(if ($r.Count -eq 1) { $r[0] } elseif ($r.Count -gt 1) { , $r }) }
            }
            catch { [pscustomobject]@{ K = $j[0]; X = $j[1]; E = $_.Exception.Message } }
        }
        if ($itemJobs.Count -gt 0) {
            $blocks = @(foreach ($j in $itemJobs) { __pcBlockOf $j[1] })
            $failed = @{}
            $n = [Math]::Min($items.Count, $max)
            for ($i = 0; $i -lt $n; $i++) {
                for ($c = 0; $c -lt $blocks.Count; $c++) {
                    try {
                        $v = & $blocks[$c] $items[$i]
                        if ($null -ne $v -and '' -ne $v) { [pscustomobject]@{ K = 'item'; X = $itemJobs[$c][0]; I = $i; V = $v } }
                    }
                    catch {
                        if (-not $failed.ContainsKey($c)) {
                            $failed[$c] = $true
                            [pscustomobject]@{ K = 'item'; X = $itemJobs[$c][0]; E = $_.Exception.Message }
                        }
                    }
                }
            }
        }
        """;
}

/// <summary>What a listing asks to be computed after it: built by <see cref="Lister.List"/>, run by <see cref="DecorationQueue"/>.</summary>
internal sealed class DecorationJob
{
    public required string Key;
    public required List<string> Ids;
    public required string Path;
    public required string[] Names;
    public required PSObject[] Items;
    public required IReadOnlyList<PcColumnDef> Columns;
    public required IReadOnlyList<PcColorDef> Colors;
    public required IReadOnlyList<PcFolderInfoDef> Infos;
}

/// <summary>
/// Runs the deferred decorations of listings in the pool, at most <see cref="MaxRunning"/> at once, and sends each
/// result as a <c>decorate</c> event. A listing of a folder whose job is still waiting joins that job (its id is
/// added), so a burst of reloads costs one run.
/// </summary>
internal sealed class DecorationQueue(Func<string, object[], TimeSpan, (List<PSObject> Output, bool Stopped)> run)
{
    public const int MaxRunning = 2;

    private readonly object _lock = new();
    private readonly List<DecorationJob> _waiting = [];
    private int _running;
    private static long _next;

    /// <summary>An id unique in the app: the process (one per session) and a counter.</summary>
    public static string NewId() => $"{Environment.ProcessId}-{Interlocked.Increment(ref _next)}";

    public void Enqueue(DecorationJob job)
    {
        lock (_lock)
        {
            var i = _waiting.FindIndex(j => string.Equals(j.Key, job.Key, StringComparison.OrdinalIgnoreCase));
            if (i >= 0)
            {
                job.Ids.InsertRange(0, _waiting[i].Ids);
                _waiting[i] = job;
            }
            else _waiting.Add(job);
        }
        Pump();
    }

    private void Pump()
    {
        for (;;)
        {
            DecorationJob job;
            lock (_lock)
            {
                if (_running >= MaxRunning || _waiting.Count == 0) return;
                job = _waiting[0];
                _waiting.RemoveAt(0);
                _running++;
            }
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try { Engine.Send(Run(job)); }
                catch (Exception ex) { Engine.Send(new { t = "log", level = "error", message = "Decorations failed: " + ex.Message }); }
                finally
                {
                    lock (_lock) _running--;
                    Pump();
                }
            });
        }
    }

    private object Run(DecorationJob job)
    {
        var folderJobs = new List<object[]>();
        for (var c = 0; c < job.Columns.Count; c++) folderJobs.Add(["col", c, job.Columns[c].Script]);
        for (var c = 0; c < job.Colors.Count; c++) if (!job.Colors[c].PerItem) folderJobs.Add(["color", c, job.Colors[c].Script]);
        for (var c = 0; c < job.Infos.Count; c++) if (job.Infos[c].Folder is { } f) folderJobs.Add(["info", c, f]);
        var itemJobs = new List<object[]>();
        for (var c = 0; c < job.Colors.Count; c++) if (job.Colors[c].PerItem) itemJobs.Add([c, job.Colors[c].Script]);

        var errors = new Dictionary<string, string>();
        List<PSObject> output;
        try
        {
            (output, var stopped) = run(PcDecorations.DecorateScript,
                [job.Path, job.Names, job.Items, folderJobs.ToArray(), itemJobs.ToArray(), PcColumns.MaxItems], PcDecorations.Budget);
            if (stopped) errors["(decorations)"] = $"stopped after {PcDecorations.Budget.TotalSeconds:0} s";
        }
        catch (Exception ex)
        {
            output = [];
            errors["(decorations)"] = ex.Message;
        }

        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        var folded = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < job.Names.Length; i++)
        {
            index.TryAdd(job.Names[i], i);
            folded.TryAdd(job.Names[i], i);
        }
        int IndexOf(string name) => index.TryGetValue(name, out var i) ? i : folded.TryGetValue(name, out i) ? i : -1;

        var cells = new Dictionary<string, List<object[]>>();
        // Styles by colour rule, so they merge in registration order whatever order the results came in.
        var byRule = new Dictionary<int, Dictionary<int, PcStyle>>();
        var tags = new List<string>();
        var status = new List<string>();
        var titles = new List<string>();

        foreach (var o in output)
        {
            var kind = Unwrap(o.Properties["K"]?.Value) as string;
            if (Unwrap(o.Properties["X"]?.Value) is not int x) continue;
            var name = kind switch
            {
                "col" when x < job.Columns.Count => job.Columns[x].Name,
                "color" or "item" when x < job.Colors.Count => job.Colors[x].Name,
                "info" when x < job.Infos.Count => job.Infos[x].Name,
                _ => null,
            };
            if (name is null) continue;
            if (o.Properties["E"]?.Value is { } err)
            {
                errors.TryAdd(name, PcColumns.Cell(err));
                continue;
            }
            var v = o.Properties["V"]?.Value;
            try
            {
                switch (kind)
                {
                    case "col":
                        var list = new List<object[]>();
                        foreach (var (key, value) in Pairs(v))
                            if (IndexOf(key) is var i && i >= 0) list.Add([i, PcColumns.Cell(value, trim: false)]);
                        cells[name] = list;
                        break;
                    case "color":
                        var rule = Rule(byRule, x);
                        foreach (var (key, value) in Pairs(v))
                            if (IndexOf(key) is var i && i >= 0 && PcStyle.From(value) is { } st) rule[i] = st;
                        break;
                    case "item":
                        if (Unwrap(o.Properties["I"]?.Value) is int at && at >= 0 && at < job.Names.Length && PcStyle.From(v) is { } its)
                            Rule(byRule, x)[at] = its;
                        break;
                    case "info":
                        if (!LanguagePrimitives.IsTrue(v)) break;
                        var info = job.Infos[x];
                        tags.AddRange(info.Tags);
                        tags.AddRange(Strings(Prop(v, "Tags")));
                        if (Prop(v, "Status") is { } s && PcColumns.Cell(s) is { Length: > 0 } text)
                            status.Add(text.Length > PcDecorations.MaxStatus ? text[..(PcDecorations.MaxStatus - 1)] + "…" : text);
                        if (Prop(v, "Title") is { } t && t.ToString() is { Length: > 0 } title) titles.Add(title.Length > 500 ? title[..500] : title);
                        break;
                }
            }
            catch (Exception ex) { errors.TryAdd(name, ex.Message); }
        }

        // One style per item: the rules merged per property in registration order; equal styles share an entry.
        var palette = new List<PcStyle>();
        var paletteIndex = new Dictionary<PcStyle, int>();
        var styles = new List<int[]>();
        var merged = new Dictionary<int, PcStyle>();
        foreach (var rule in byRule.OrderBy(r => r.Key))
            foreach (var (i, st) in rule.Value)
                merged[i] = merged.TryGetValue(i, out var had) ? had.Merge(st) : st;
        foreach (var (i, st) in merged.OrderBy(m => m.Key))
        {
            if (st.IsEmpty) continue;
            if (!paletteIndex.TryGetValue(st, out var k))
            {
                k = palette.Count;
                palette.Add(st);
                paletteIndex[st] = k;
            }
            styles.Add([i, k]);
        }

        return new
        {
            t = "decorate",
            ids = job.Ids,
            path = job.Path,
            columns = cells,
            palette,
            styles,
            tags = PcDecorations.CleanTags(tags).Take(PcDecorations.MaxTags).ToArray(),
            status = string.Join(" · ", status),
            title = string.Join("\n", titles),
            errors,
        };
    }

    private static Dictionary<int, PcStyle> Rule(Dictionary<int, Dictionary<int, PcStyle>> byRule, int x)
    {
        if (!byRule.TryGetValue(x, out var r)) byRule[x] = r = [];
        return r;
    }

    private static object? Unwrap(object? o) => o is PSObject p ? p.BaseObject : o;

    /// <summary>A hashtable's (or object's) name → value pairs; nothing for other values.</summary>
    private static IEnumerable<(string Key, object? Value)> Pairs(object? v)
    {
        var u = v is PSObject p && p.BaseObject is not PSCustomObject ? p.BaseObject : v;
        if (u is IDictionary d)
        {
            foreach (DictionaryEntry e in d)
                if (e.Key?.ToString() is { Length: > 0 } k) yield return (k, e.Value);
        }
        else if (u is PSObject pso)
        {
            foreach (var prop in pso.Properties) yield return (prop.Name, prop.Value);
        }
        else if (u is not null)
            throw new ArgumentException("a -Folder block returns a hashtable: name → value.");
    }

    private static object? Prop(object? v, string name)
    {
        var u = v is PSObject p && p.BaseObject is not PSCustomObject ? p.BaseObject : v;
        if (u is IDictionary d)
        {
            foreach (DictionaryEntry e in d)
                if (string.Equals(e.Key?.ToString(), name, StringComparison.OrdinalIgnoreCase)) return Unwrap(e.Value);
            return null;
        }
        return u is PSObject pso ? Unwrap(pso.Properties[name]?.Value) : null;
    }

    private static IEnumerable<string> Strings(object? v) => v switch
    {
        null => [],
        string s => [s],
        IEnumerable e => e.Cast<object?>().Select(x => Unwrap(x)?.ToString() ?? ""),
        _ => [v.ToString() ?? ""],
    };
}

/// <summary>Register-PcFolderInfo: tags for a folder (scoping keys, commands, menus, columns, colours) and a status text.</summary>
[Cmdlet(VerbsLifecycle.Register, "PcFolderInfo")]
public sealed class RegisterFolderInfoCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public string Name { get; set; } = "";

    [Parameter(Mandatory = true)]
    public string[] Provider { get; set; } = [];

    [Parameter]
    public string[] Path { get; set; } = [];

    /// <summary>The tags a true -Test (or any -Folder result) gives; default: the name in lower case.</summary>
    [Parameter]
    public string[] Tag { get; set; } = [];

    /// <summary>param($Folder): true or false, during the listing; must be cheap (no process).</summary>
    [Parameter]
    public ScriptBlock? Test { get; set; }

    /// <summary>param($Folder): $null or @{Tags; Status; Title}, after the listing.</summary>
    [Parameter]
    public ScriptBlock? Folder { get; set; }

    protected override void EndProcessing()
    {
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool"))) return;
        var name = Name.Trim();
        if (name.Length == 0) Fail("-Name is empty.", "PcFolderInfoName");
        var providers = Provider.Select(p => p.Trim()).Where(p => p.Length > 0).ToArray();
        if (providers.Length == 0) Fail("-Provider is empty.", "PcFolderInfoProvider");
        if (Test is null && Folder is null) Fail("give -Test, -Folder or both.", "PcFolderInfoBlock");
        if (Decorated.Note(SessionState, name)) return;
        var tags = PcDecorations.CleanTags(Tag);
        if (tags.Length == 0) tags = PcDecorations.CleanTags([name]);
        PcDecorations.Register(new PcFolderInfoDef(name, providers, Path.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray(),
            tags, Test?.ToString(), Folder?.ToString()));
    }

    private void Fail(string message, string id) =>
        ThrowTerminatingError(new ErrorRecord(new ArgumentException("Register-PcFolderInfo: " + message), id, ErrorCategory.InvalidArgument, null));
}

/// <summary>Register-PcColor: a script colour rule for files and folders in the panels (#197).</summary>
[Cmdlet(VerbsLifecycle.Register, "PcColor", DefaultParameterSetName = "Item")]
public sealed class RegisterColorCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public string Name { get; set; } = "";

    [Parameter(Mandatory = true)]
    public string[] Provider { get; set; } = [];

    [Parameter]
    public string[] Path { get; set; } = [];

    /// <summary>Only in folders with all these tags.</summary>
    [Parameter]
    public string[] Tag { get; set; } = [];

    /// <summary>param($Item): a style for the item, or nothing.</summary>
    [Parameter(Mandatory = true, ParameterSetName = "Item")]
    public ScriptBlock Item { get; set; } = null!;

    /// <summary>param($Folder, $Names): a hashtable name → style for the folder's items.</summary>
    [Parameter(Mandatory = true, ParameterSetName = "Folder")]
    public ScriptBlock Folder { get; set; } = null!;

    protected override void EndProcessing()
    {
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool"))) return;
        var name = Name.Trim();
        if (name.Length == 0)
            ThrowTerminatingError(new ErrorRecord(new ArgumentException("Register-PcColor: -Name is empty."), "PcColorName", ErrorCategory.InvalidArgument, null));
        var providers = Provider.Select(p => p.Trim()).Where(p => p.Length > 0).ToArray();
        if (providers.Length == 0)
            ThrowTerminatingError(new ErrorRecord(new ArgumentException("Register-PcColor: -Provider is empty."), "PcColorProvider", ErrorCategory.InvalidArgument, null));
        if (Decorated.Note(SessionState, name)) return;
        var perItem = ParameterSetName == "Item";
        PcDecorations.Register(new PcColorDef(name, providers, Path.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray(),
            PcDecorations.CleanTags(Tag), (perItem ? Item : Folder).ToString(), perItem));
    }
}

internal static class Decorated
{
    /// <summary>Test-PcPlugin's runspace: the name is only noted, for its report. True when it was.</summary>
    public static bool Note(SessionState state, string name)
    {
        var noted = state.PSVariable.GetValue("__pcTestDecorations");
        if ((noted is PSObject wrapped ? wrapped.BaseObject : noted) is not List<string> list) return false;
        list.Add(name);
        return true;
    }
}
