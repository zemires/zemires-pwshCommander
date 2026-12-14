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
        Engine.Send(new
        {
            t = "list",
            title = Title.Length > 0 ? Title : $"{items.Count} items",
            provider = listProvider,
            items,
            format,
            formatted = format is not null || objects.Count == 0,
        });
    }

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
