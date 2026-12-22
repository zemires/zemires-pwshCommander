// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// Shows a collection in the app as an item list in a popup (Find Files uses it for $found). Columns come
/// from the items' format data, as in the panels' PowerShell format view; items with a path (files,
/// folders, zip entries, provider items) can be opened, viewed, edited, copied, moved and deleted there.
/// <code>Show-PcList $found</code> or <code>Get-ChildItem -Recurse *.log | Show-PcList -Title Logs</code>
/// </summary>
[Cmdlet(VerbsCommon.Show, "PcList")]
public sealed class ShowPcListCommand : PSCmdlet
{
    /// <summary>Items formatted with their table view only up to this many (each cell is evaluated).</summary>
    private const int MaxFormatted = 5000;

    [Parameter(Position = 0, ValueFromPipeline = true)]
    [AllowNull, AllowEmptyCollection]
    // PSObject, not object: binding to object[] unwraps each item, and a PSCustomObject (a plugin drive's
    // items) keeps its notes, PSPath included, only on its wrapper.
    public PSObject[]? InputObject { get; set; }

    /// <summary>The popup's title.</summary>
    [Parameter]
    public string Title { get; set; } = "";

    /// <summary>
    /// Keys for this list only: @{ Key = 'Del'; Title = 'Recycle'; Command = { … } | 'actionId'; Drop = $true }.
    /// A scriptblock is typed in the session with $sel/$selPaths = the list's targets; Drop takes them out of the
    /// list when it succeeds. A string is a UI action id or a keys.ps1 command name.
    /// </summary>
    [Parameter]
    public Hashtable[]? Actions { get; set; }

    /// <summary>
    /// Names the list (API 1.5): when the open list has the same id, these items replace its items in place,
    /// keeping the cursor and the selection by path (a list action that changes items shows them again so).
    /// </summary>
    [Parameter]
    public string? Id { get; set; }

    /// <summary>The keys DSL's chord check (__pcTestChord in dsl.ps1).</summary>
    private static readonly System.Text.RegularExpressions.Regex Chord = new(
        @"^(Ctrl\+)?(Alt\+)?(Shift\+)?(F([1-9]|1[0-9]|2[0-4])|[A-Z0-9]|Up|Down|Left|Right|PageUp|PageDown|Home|End|Enter|Esc|Tab|Space|Backspace|Ins|Del|ContextMenu|Num[-+*/]|[^\sA-Za-z0-9])$",
        System.Text.RegularExpressions.RegexOptions.IgnoreCase);

    /// <summary>Keys the popup itself uses: close, and go to the item.</summary>
    private static readonly string[] Reserved = ["Esc", "Ctrl+Enter"];

    private readonly List<PSObject> _items = new();

    protected override void ProcessRecord()
    {
        if (InputObject is null) return;
        foreach (var o in InputObject) Add(o);
    }

    /// <summary>Collections passed as one argument are flattened (Show-PcList $found, a list of lists).</summary>
    private void Add(object? o)
    {
        var b = o is PSObject p ? p.BaseObject : o;
        if (b is null) return;
        if (b is IEnumerable list and not string and not IDictionary)
        {
            foreach (var x in list) Add(x);
            return;
        }
        _items.Add(o as PSObject ?? PSObject.AsPSObject(o!));
    }

    protected override void EndProcessing()
    {
        // Checked first: a bad action is an error and shows nothing.
        var actions = ListActions();
        var entries = new List<Entry>(_items.Count);
        var objects = new List<PSObject>(_items.Count);
        var paths = new List<string>(_items.Count);
        var providers = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var o in _items)
        {
            var e = Lister.Map(o) ?? new Entry(o.BaseObject?.ToString() ?? "", false, -1, 0, "");
            // Size and time from the object itself where the provider listing has none (zip entries, custom objects).
            if (e.s < 0 && !e.d && o.Properties["Length"]?.Value is { } len && long.TryParse(len.ToString(), out var l)) e = e with { s = l };
            if (e.m == 0 && o.Properties["LastWriteTime"]?.Value is { } t && (t is PSObject tp ? tp.BaseObject : t) is DateTime dt)
                e = e with { m = new DateTimeOffset(dt).ToUnixTimeMilliseconds() };
            entries.Add(e);
            objects.Add(o);
            paths.Add(PathOf(o, out var provider));
            if (provider.Length > 0) providers.Add(provider);
        }

        object? format = null;
        if (objects.Count > 0 && objects.Count <= MaxFormatted)
        {
            // In this runspace, on the pipeline thread: the items may carry scriptblocks of this session.
            try
            {
                var r = ScriptBlock.Create(ListFormat.Script).Invoke((object)objects.ToArray());
                if (r.Count > 0) format = ListFormat.Columns(r[0], entries);
            }
            catch (Exception ex) { WriteWarning("Show-PcList: the items could not be formatted: " + ex.Message); }
        }

        // One provider for the list's operations: zip entries need the archive cmdlets, which also take plain files.
        var listProvider = providers.Count == 1 ? providers.First()
            : providers.SetEquals(["FileSystem", "Archive"]) ? "Archive"
            : "";
        var items = new List<object>(entries.Count);
        for (var i = 0; i < entries.Count; i++)
        {
            var e = entries[i];
            items.Add(new { e.n, e.d, e.s, e.m, e.a, e.f, p = paths[i] });
        }
        var ev = new Dictionary<string, object?>
        {
            ["t"] = "list",
            ["title"] = Title.Length > 0 ? Title : $"{items.Count} items",
            ["provider"] = listProvider,
            ["items"] = items,
            ["format"] = format,
            ["formatted"] = format is not null || objects.Count == 0,
        };
        if (actions.Count > 0) ev["actions"] = actions;
        if (!string.IsNullOrWhiteSpace(Id)) ev["id"] = Id.Trim();
        Engine.Send(ev);
    }

    private List<Dictionary<string, object>> ListActions()
    {
        var list = new List<Dictionary<string, object>>();
        var chords = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < (Actions?.Length ?? 0); i++)
        {
            var h = new Hashtable(Actions![i], StringComparer.OrdinalIgnoreCase);
            var what = $"action {i + 1}";
            var key = Unwrap(h["Key"])?.ToString()?.Trim() ?? "";
            if (key.Length == 0) Fail($"{what} has no Key.");
            if (!Chord.IsMatch(key)) Fail($"{what}: '{key}' is not a key chord (examples: Del, F2, Ctrl+K, Alt+Left).");
            if (Reserved.Contains(key, StringComparer.OrdinalIgnoreCase)) Fail($"{what}: '{key}' is used by the list (Esc closes it, Ctrl+Enter goes to the item).");
            if (!chords.Add(key)) Fail($"{what}: the key '{key}' is used twice.");
            var title = Unwrap(h["Title"])?.ToString()?.Trim() ?? "";
            if (title.Length == 0) Fail($"{what} ({key}) has no Title.");
            var a = new Dictionary<string, object> { ["chord"] = key, ["title"] = title };
            switch (Unwrap(h["Command"]))
            {
                case ScriptBlock sb:
                    a["script"] = sb.ToString();
                    break;
                case string s when s.Trim().Length > 0:
                    a["action"] = s.Trim();
                    break;
                default:
                    Fail($"{what} ({key}) has no Command (a scriptblock, or a UI action id or command name).");
                    break;
            }
            a["drop"] = h["Drop"] is { } d && LanguagePrimitives.IsTrue(d);
            list.Add(a);
        }
        return list;
    }

    private static object? Unwrap(object? o) => o is PSObject p ? p.BaseObject : o;

    private void Fail(string message) =>
        ThrowTerminatingError(new ErrorRecord(new ArgumentException("Show-PcList: " + message), "PcListAction", ErrorCategory.InvalidArgument, null));

    /// <summary>The path the app's commands use: file-system path, the virtual path of a zip entry, else PSPath.</summary>
    private static string PathOf(PSObject o, out string provider)
    {
        if (o.BaseObject is FileSystemInfo f)
        {
            provider = "FileSystem";
            return f.FullName;
        }
        if (o.TypeNames.Contains("PwshCommander.ArchiveEntry") && o.Properties["FullName"]?.Value is string full)
        {
            provider = "Archive";
            return full;
        }
        provider = (o.Properties["PSProvider"]?.Value is { } pv ? (pv is PSObject pp ? pp.BaseObject : pv) as ProviderInfo : null)?.Name ?? "";
        if (o.Properties["PSPath"]?.Value is string ps)
        {
            if (provider == "FileSystem") return ps[(ps.IndexOf("::", StringComparison.Ordinal) + 2)..];
            // A plugin drive's item as the panels show it: Demo:\sub\file.
            if (provider == ScriptDriveProvider.ProviderName) return Paths.Plain(ps);
            return ps;
        }
        return "";
    }
}
