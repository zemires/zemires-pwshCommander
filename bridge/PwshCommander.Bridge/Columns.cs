using System.Collections;
using System.Management.Automation;
using System.Text;

namespace PwshCommander.Bridge;

/// <summary>A plugin column (Register-PcColumn): its value scriptblock is kept as text and runs in the listing pool.</summary>
public sealed record PcColumnDef(string Name, string[] Providers, string[] Paths, string Script, int Width, string Align);

/// <summary>
/// The plugin columns of this process. The main session's plugin load runs between <see cref="Begin"/> and
/// <see cref="Commit"/>, so a reload replaces the whole set; a column registered outside that (typed in the
/// terminal) joins the current set. Listing runspaces load the plugins too, but their registrations are ignored.
/// </summary>
public static class PcColumns
{
    /// <summary>At most this many columns per listing (in registration order).</summary>
    public const int MaxColumns = 3;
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
    }

    public static void Commit()
    {
        lock (Lock)
        {
            if (_pending is null) return;
            _current = _pending;
            _pending = null;
        }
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

    /// <summary>The columns of a listing of <paramref name="path"/> (a folder of <paramref name="provider"/>).</summary>
    internal static IReadOnlyList<PcColumnDef> For(string provider, string path)
    {
        var all = _current;
        if (all.Count == 0) return [];
        var folders = Folders(path);
        return all.Where(c => c.Providers.Contains(provider, StringComparer.OrdinalIgnoreCase)
                              && (c.Paths.Length == 0 || c.Paths.Any(p => folders.Any(Wildcard(p).IsMatch))))
            .Take(MaxColumns).ToList();
    }

    /// <summary>The folder and every folder above it, without trailing separators (a root keeps its own).</summary>
    private static List<string> Folders(string path)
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
    public static string Cell(object? v)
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
        s = sb.ToString().Trim();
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
[Cmdlet(VerbsLifecycle.Register, "PcColumn")]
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
    [Parameter(Mandatory = true)]
    public ScriptBlock Value { get; set; } = null!;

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
        PcColumns.Register(new PcColumnDef(Name.Trim(), providers, Path.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray(),
            Value.ToString(), Width, Align.ToLowerInvariant()));
    }
}
