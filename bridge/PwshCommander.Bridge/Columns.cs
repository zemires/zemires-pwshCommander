// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;
using System.Text;

namespace PwshCommander.Bridge;

/// <summary>
/// A plugin column (Register-PcColumn): its scriptblock is kept as text and runs in the listing pool. A
/// <see cref="Deferred"/> column's script is a -Folder block (param($Folder, $Names) → name → value) that runs after
/// the listing (Decorations.cs); <see cref="Tags"/>: the folder must have all of them (Register-PcFolderInfo).
/// </summary>
public sealed record PcColumnDef(string Name, string[] Providers, string[] Paths, string Script, int Width, string Align,
    string[]? Tags = null, bool Deferred = false);

/// <summary>
/// The plugin columns of this process. The main session's plugin load runs between <see cref="Begin"/> and
/// <see cref="Commit"/>, so a reload replaces the whole set; a column registered outside that (typed in the
/// terminal) joins the current set. Listing runspaces load the plugins too, but their registrations are ignored.
/// </summary>
public static class PcColumns
{
    /// <summary>At most this many per-item (-Value) columns per listing (in registration order).</summary>
    public const int MaxColumns = 3;
    /// <summary>
    /// At most this many -Folder columns per listing (in registration order): they run after the listing, so the
    /// panel never waits for them, and get their own share (API 1.14).
    /// </summary>
    public const int MaxFolderColumns = 6;
    /// <summary>Values for at most this many items per listing.</summary>
    public const int MaxItems = 2000;
    /// <summary>All columns of one listing together stop after this long.</summary>
    public static readonly TimeSpan Budget = TimeSpan.FromSeconds(2);
    public const int MaxCell = 200;

    private static readonly object Lock = new();
    private static IReadOnlyList<PcColumnDef> _current = [];
    private static List<PcColumnDef>? _pending;

    public static void Begin()
    {
        lock (Lock) _pending = [];
        // Colour rules and folder infos (Decorations.cs) load and reload together with the columns.
        PcDecorations.Begin();
    }

    public static void Commit()
    {
        lock (Lock)
        {
            if (_pending is not null)
            {
                _current = _pending;
                _pending = null;
            }
        }
        PcDecorations.Commit();
    }

    internal static void Register(PcColumnDef def)
    {
        lock (Lock)
        {
            if (_pending is not null) Upsert(_pending, def);
            else
            {
                var next = new List<PcColumnDef>(_current);
                Upsert(next, def);
                _current = next;
            }
        }
    }

    private static void Upsert(List<PcColumnDef> list, PcColumnDef def)
    {
        var i = list.FindIndex(c => string.Equals(c.Name, def.Name, StringComparison.OrdinalIgnoreCase));
        if (i >= 0) list[i] = def;
        else list.Add(def);
    }

    /// <summary>
    /// The columns of a listing of <paramref name="path"/> (a folder of <paramref name="provider"/> with
    /// <paramref name="tags"/>): the per-item ones, or with <paramref name="deferred"/> the -Folder ones.
    /// </summary>
    internal static IReadOnlyList<PcColumnDef> For(string provider, string path, IReadOnlyCollection<string>? tags = null, bool deferred = false)
    {
        var all = _current;
        if (all.Count == 0) return [];
        var folders = Folders(path);
        return all.Where(c => c.Deferred == deferred && Applies(c.Providers, c.Paths, c.Tags, provider, folders, tags))
            .Take(deferred ? MaxFolderColumns : MaxColumns).ToList();
    }

    /// <summary>
    /// Whether a registration of these providers, path wildcards and tags covers a folder (<paramref name="folders"/>
    /// from <see cref="Folders"/>, <paramref name="tags"/> the folder's).
    /// </summary>
    internal static bool Applies(string[] providers, string[] paths, string[]? want, string provider, List<string> folders, IReadOnlyCollection<string>? tags) =>
        providers.Contains(provider, StringComparer.OrdinalIgnoreCase)
        && (paths.Length == 0 || paths.Any(p => folders.Any(Wildcard(p).IsMatch)))
        && (want is null || want.Length == 0 || (tags is not null && want.All(t => tags.Contains(t, StringComparer.OrdinalIgnoreCase))));

    /// <summary>The folder and every folder above it, without trailing separators (a root keeps its own).</summary>
    internal static List<string> Folders(string path)
    {
        var list = new List<string>();
        var p = path;
        while (p.Length > 0)
        {
            var trimmed = p.TrimEnd('\\', '/');
            // A drive's root as `C:` (patterns lose their trailing separator too, so -Path 'C:\' matches it).
            if (trimmed.Length == 0 || trimmed.EndsWith(':')) { list.Add(trimmed.Length == 0 ? p : trimmed); break; }
            list.Add(trimmed);
            var cut = trimmed.LastIndexOfAny(['\\', '/']);
            if (cut < 0) break;
            p = trimmed[..(cut + 1)];
            if (p.StartsWith(@"\\") && p.Count(ch => ch == '\\') <= 3) break; // above \\server\share
        }
        return list;
    }

    /// <summary>A -Path pattern: * and ? are wildcards, [ and ] are plain characters (as in folder names).</summary>
    private static WildcardPattern Wildcard(string pattern) =>
        new(pattern.TrimEnd('\\', '/').Replace("[", "`[").Replace("]", "`]"), WildcardOptions.IgnoreCase);

    /// <summary>A value as one cell: single-line text of at most <see cref="MaxCell"/> characters.</summary>
    /// <summary>
    /// A value as one line of at most MaxCell characters. trim false (-Folder columns) keeps leading and trailing
    /// spaces, which can carry meaning (git's " M" and "M "); a value of spaces only is still empty.
    /// </summary>
    public static string Cell(object? v, bool trim = true)
    {
        v = v is PSObject p ? p.BaseObject : v;
        string s = v switch
        {
            null => "",
            string str => str,
            IEnumerable e => string.Join(", ", e.Cast<object?>().Select(x => (x is PSObject px ? px.BaseObject : x)?.ToString() ?? "")),
            _ => v.ToString() ?? "",
        };
        var sb = new StringBuilder(s.Length);
        foreach (var ch in s) sb.Append(char.IsControl(ch) ? ' ' : ch);
        s = sb.ToString();
        s = trim || s.Trim().Length == 0 ? s.Trim() : s;
        return s.Length > MaxCell ? s[..(MaxCell - 1)] + "…" : s;
    }

    /// <summary>
    /// Runs in a pool runspace with the listing's items: one output object per computed item (<c>I</c>, its cells
    /// <c>V</c>) and one per column whose value failed the first time (<c>C</c>, <c>E</c>), as they come, so a
    /// listing stopped at the budget keeps what it has.
    /// </summary>
    internal const string Script = """
        param($items, $scripts, $max)
        $blocks = @(foreach ($s in $scripts) { [scriptblock]::Create($s) })
        $failed = @{}
        $n = [Math]::Min($items.Count, $max)
        for ($i = 0; $i -lt $n; $i++) {
            $row = [object[]]::new($blocks.Count)
            for ($c = 0; $c -lt $blocks.Count; $c++) {
                try { $row[$c] = & $blocks[$c] $items[$i] }
                catch {
                    $row[$c] = $null
                    if (-not $failed.ContainsKey($c)) {
                        $failed[$c] = $true
                        [pscustomobject]@{ C = $c; E = $_.Exception.Message }
                    }
                }
            }
            [pscustomobject]@{ I = $i; V = $row }
        }
        """;
}

/// <summary>Register-PcColumn: an extra column in the panels' normal view, computed per item in the background.</summary>
[Cmdlet(VerbsLifecycle.Register, "PcColumn", DefaultParameterSetName = "Value")]
public sealed class RegisterColumnCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public string Name { get; set; } = "";

    /// <summary>Provider names whose folders show the column (FileSystem, Registry, a plugin drive's PcScript…).</summary>
    [Parameter(Mandatory = true)]
    public string[] Provider { get; set; } = [];

    /// <summary>Wildcards: the folder or a folder above it must match one. None: every folder of the providers.</summary>
    [Parameter]
    public string[] Path { get; set; } = [];

    /// <summary>param($Item): the cell's value; runs in the listing pool, so it sees the plugin's functions only.</summary>
    [Parameter(Mandatory = true, ParameterSetName = "Value")]
    public ScriptBlock Value { get; set; } = null!;

    /// <summary>
    /// param($Folder, $Names): the cells of a whole folder at once, as a hashtable name → value; runs after the
    /// listing, which shows at once with the column empty (API 1.7).
    /// </summary>
    [Parameter(Mandatory = true, ParameterSetName = "Folder")]
    public ScriptBlock Folder { get; set; } = null!;

    /// <summary>Only in folders with all these tags (Register-PcFolderInfo, API 1.7).</summary>
    [Parameter]
    public string[] Tag { get; set; } = [];

    /// <summary>Width in characters.</summary>
    [Parameter]
    [ValidateRange(1, 60)]
    public int Width { get; set; } = 10;

    [Parameter]
    [ValidateSet("Left", "Right")]
    public string Align { get; set; } = "Left";

    protected override void EndProcessing()
    {
        // Listing runspaces load the plugins as well: only the main session's registrations count.
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool"))) return;
        if (string.IsNullOrWhiteSpace(Name))
            ThrowTerminatingError(new ErrorRecord(new ArgumentException("Register-PcColumn: -Name is empty."), "PcColumnName", ErrorCategory.InvalidArgument, null));
        var providers = Provider.Select(p => p.Trim()).Where(p => p.Length > 0).ToArray();
        if (providers.Length == 0)
            ThrowTerminatingError(new ErrorRecord(new ArgumentException("Register-PcColumn: -Provider is empty."), "PcColumnProvider", ErrorCategory.InvalidArgument, null));
        // Test-PcPlugin's runspace: only noted, for its report.
        var noted = SessionState.PSVariable.GetValue("__pcTestColumns");
        if ((noted is PSObject wrapped ? wrapped.BaseObject : noted) is List<string> list)
        {
            list.Add(Name.Trim());
            return;
        }
        var deferred = ParameterSetName == "Folder";
        PcColumns.Register(new PcColumnDef(Name.Trim(), providers, Path.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray(),
            (deferred ? Folder : Value).ToString(), Width, Align.ToLowerInvariant(), PcDecorations.CleanTags(Tag), deferred));
    }
}
