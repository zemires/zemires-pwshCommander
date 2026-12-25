// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>
/// A describer for the explain viewer (#174, design §3): which targets it is for, its facts script (kept as text, run
/// in the listing pool) and its instructions for the model. From Register-PcDescriber, a plugin's or the user's
/// `describers\*.md`.
/// </summary>
public sealed record PcDescriber(
    string Name,
    string[] Extension,
    string[] Provider,
    string[] Path,
    string Kind,
    string? Facts,
    string Instructions,
    int MaxBytes,
    int Priority,
    string Version,
    string Source)
{
    /// <summary>Registration order in the set: a later one wins a tie.</summary>
    public int Order { get; init; }

    /// <summary>Tools the model may use while explaining: "read" (read_file, list_dir, find_items in the project).</summary>
    public string[] Tools { get; init; } = [];

    /// <summary>The describer wants images (vision, §7.3): the target's own when it is an image, and its facts' Images.</summary>
    public bool Vision { get; init; }

    /// <summary>A folder on disk that directly holds an item with one of these names (wildcards): -Contains.</summary>
    public string[] Contains { get; init; } = [];

    /// <summary>The instructions' `## Per part` section: asked for each part (§4.3).</summary>
    public string PerPart { get; init; } = "";

    /// <summary>The instructions' `## Combine` section: asked when the parts' answers are combined.</summary>
    public string Combine { get; init; } = "";

    /// <summary>The same describer with its instructions split into main, per part and combine.</summary>
    internal PcDescriber WithSections()
    {
        var (main, perPart, combine) = PcDescribers.Sections(Instructions);
        return this with { Instructions = main, PerPart = perPart, Combine = combine };
    }

    /// <summary>How many conditions it sets: the more specific one wins a tie of priority.</summary>
    public int Conditions => (Extension.Length > 0 ? 1 : 0) + (Provider.Length > 0 ? 1 : 0) + (Path.Length > 0 ? 1 : 0) + (Kind.Length > 0 ? 1 : 0) + (Contains.Length > 0 ? 1 : 0);
}

/// <summary>What Get-PcDescriber -Path tells: the describer a target gets, and why.</summary>
public sealed record PcDescriberMatch(string Path, string Provider, string Kind, string Describer, string Source, string Reason, string[] Candidates);

/// <summary>
/// The describers of this process (design §3), as <see cref="PcColumns"/>: the main session's load (keys.ps1, the
/// plugins, the user's folder) runs between <see cref="Begin"/> and <see cref="Commit"/>, so a reload replaces the set;
/// registrations in listing runspaces are ignored. The shipped describers' instructions
/// (`agent\describers\&lt;name&gt;.md`) are kept apart: they only give the built-in describers their instructions.
/// </summary>
public static class PcDescribers
{
    public const int MaxInstructions = 32_768;
    public const int MaxFile = 64 * 1024;
    /// <summary>A -Facts script stops after this long.</summary>
    public static readonly TimeSpan FactsBudget = TimeSpan.FromSeconds(10);

    private static readonly Regex ValidName = new("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", RegexOptions.CultureInvariant);
    public static readonly string[] Kinds = ["File", "Folder", "Item"];

    private static readonly object Lock = new();
    private static IReadOnlyList<PcDescriber> _current = [];
    private static List<PcDescriber>? _pending;
    private static int _order;
    private static IReadOnlyDictionary<string, PcDescriber> _builtin = new Dictionary<string, PcDescriber>();
    public static readonly string[] ToolNames = ["read"];

    private static readonly Regex SectionHeading = new(@"^##\s+(Per part|Combine)\s*$", RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    /// <summary>Splits instructions at their `## Per part` and `## Combine` headings: (main, per part, combine).</summary>
    public static (string Main, string PerPart, string Combine) Sections(string text)
    {
        var ms = SectionHeading.Matches(text);
        if (ms.Count == 0) return (text.Trim(), "", "");
        var main = text[..ms[0].Index].Trim();
        string perPart = "", combine = "";
        for (var i = 0; i < ms.Count; i++)
        {
            var end = i + 1 < ms.Count ? ms[i + 1].Index : text.Length;
            var body = text[(ms[i].Index + ms[i].Length)..end].Trim();
            if (ms[i].Groups[1].Value.Equals("Combine", StringComparison.OrdinalIgnoreCase)) combine = body;
            else perPart = body;
        }
        return (main, perPart, combine);
    }

    public static IReadOnlyList<PcDescriber> Current => _current;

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

    internal static void Register(PcDescriber d)
    {
        lock (Lock)
        {
            d = d with { Order = ++_order };
            if (_pending is not null) Upsert(_pending, d);
            else
            {
                var next = new List<PcDescriber>(_current);
                Upsert(next, d);
                _current = next;
            }
        }
    }

    /// <summary>Removes a describer by name; false when there is none.</summary>
    internal static bool Unregister(string name)
    {
        lock (Lock)
        {
            var list = _pending ?? new List<PcDescriber>(_current);
            var n = list.RemoveAll(d => string.Equals(d.Name, name, StringComparison.OrdinalIgnoreCase));
            if (_pending is null) _current = list;
            return n > 0;
        }
    }

    private static void Upsert(List<PcDescriber> list, PcDescriber d)
    {
        var i = list.FindIndex(x => string.Equals(x.Name, d.Name, StringComparison.OrdinalIgnoreCase));
        if (i >= 0) list.RemoveAt(i);
        list.Add(d);
    }

    internal static string? NameError(string name) =>
        ValidName.IsMatch(name) ? null : $"'{name}' is not a describer name: letters, digits, '.', '_' and '-', at most 64.";

    /// <summary>A version from what the describer is: its source's version and a hash of its definition.</summary>
    internal static string AutoVersion(string? baseVersion, params string?[] parts)
    {
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\u0001", parts.Select(p => p ?? ""))))).ToLowerInvariant()[..12];
        return string.IsNullOrEmpty(baseVersion) ? hash : $"{baseVersion}-{hash}";
    }

    // ---------------------------------------------------------------- matching (design §3.3)

    /// <summary>
    /// The describer for a target: of those whose conditions all hold, the highest priority, then the most
    /// conditions, then the latest registered. Null: the built-in describer of its kind.
    /// </summary>
    /// <param name="folder">The target's folder on disk, for Contains; null when it is none.</param>
    public static PcDescriber? Match(string path, string provider, string kind, string? folder = null) => Candidates(path, provider, kind, folder).FirstOrDefault();

    /// <summary>Every describer that matches, the winner first.</summary>
    public static IEnumerable<PcDescriber> Candidates(string path, string provider, string kind, string? folder = null) =>
        _current.Where(d => Matches(d, path, provider, kind, folder))
            .OrderByDescending(d => d.Priority).ThenByDescending(d => d.Conditions).ThenByDescending(d => d.Order);

    internal static bool Matches(PcDescriber d, string path, string provider, string kind, string? folder)
    {
        if (d.Kind.Length > 0 && !d.Kind.Equals(kind, StringComparison.OrdinalIgnoreCase)) return false;
        if (d.Provider.Length > 0 && !d.Provider.Contains(provider, StringComparer.OrdinalIgnoreCase)) return false;
        if (d.Extension.Length > 0)
        {
            var ext = Extension(path);
            if (ext.Length == 0 || !d.Extension.Contains(ext, StringComparer.OrdinalIgnoreCase)) return false;
        }
        if (d.Path.Length > 0)
        {
            var full = path.TrimEnd('\\', '/');
            if (!d.Path.Any(p => new WildcardPattern(p.Replace("[", "`[").Replace("]", "`]"), WildcardOptions.IgnoreCase).IsMatch(full))) return false;
        }
        // Last: it reads the disk.
        return d.Contains.Length == 0 || (folder is not null && Holds(folder, d.Contains));
    }

    /// <summary>Whether a folder on disk directly holds an item with one of the names (wildcards); false when it cannot be read.</summary>
    private static bool Holds(string folder, string[] names)
    {
        try
        {
            return new DirectoryInfo(folder).EnumerateFileSystemInfos()
                .Any(x => names.Any(n => System.IO.Enumeration.FileSystemName.MatchesSimpleExpression(n, x.Name)));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
    }

    /// <summary>What is wrong with a -Contains name; null when nothing is.</summary>
    internal static string? ContainsError(string name) =>
        name.IndexOfAny(['\\', '/', ':']) >= 0 ? $"'{name}' must be the name of an item directly in the folder, not a path" : null;

    /// <summary>The extension of the path's last segment, without the dot.</summary>
    internal static string Extension(string path)
    {
        var name = path.TrimEnd('\\', '/');
        var cut = name.LastIndexOfAny(['\\', '/', ':']);
        if (cut >= 0) name = name[(cut + 1)..];
        var dot = name.LastIndexOf('.');
        return dot > 0 ? name[(dot + 1)..] : "";
    }

    /// <summary>Why <paramref name="d"/> matches, in words (Get-PcDescriber -Path).</summary>
    internal static string Why(PcDescriber d)
    {
        var parts = new List<string>();
        if (d.Kind.Length > 0) parts.Add($"kind {d.Kind}");
        if (d.Provider.Length > 0) parts.Add($"provider {string.Join(", ", d.Provider)}");
        if (d.Extension.Length > 0) parts.Add($"extension {string.Join(", ", d.Extension)}");
        if (d.Path.Length > 0) parts.Add($"path {string.Join(", ", d.Path)}");
        if (d.Contains.Length > 0) parts.Add($"contains {string.Join(", ", d.Contains)}");
        var what = parts.Count == 0 ? "no conditions (every target)" : string.Join("; ", parts);
        return $"{what}; priority {d.Priority}";
    }

    // ---------------------------------------------------------------- the built-in describers' instructions

    /// <summary>The shipped describer file of a built-in describer (generic, image…): instructions, tools, version.</summary>
    public static PcDescriber? Builtin(string name) => _builtin.GetValueOrDefault(name);

    /// <summary>Reads the shipped `agent\describers\*.md` (front matter: name only); errors as messages.</summary>
    public static string[] LoadBuiltin(string dir)
    {
        var errors = new List<string>();
        var map = new Dictionary<string, PcDescriber>(StringComparer.OrdinalIgnoreCase);
        if (Directory.Exists(dir))
        {
            foreach (var file in Directory.EnumerateFiles(dir, "*.md").Order(StringComparer.OrdinalIgnoreCase))
            {
                var r = ParseFile(file, "describer (shipped)", null);
                errors.AddRange(r.Errors);
                if (r.Describer is { } d) map[d.Name] = d;
            }
        }
        _builtin = map;
        return errors.ToArray();
    }

    // ---------------------------------------------------------------- Markdown describers (design §3.2)

    /// <summary>What a folder of Markdown describers gave: the names registered (or found, without register) and errors.</summary>
    public sealed record FolderResult(string[] Names, string[] Errors);

    /// <summary>
    /// Reads `*.md` of a folder (a plugin's `describers`, the user's) and registers each (unless
    /// <paramref name="register"/> is false: Test-PcPlugin). Errors read `describer &lt;file&gt;: &lt;message&gt; (line N)`.
    /// </summary>
    public static FolderResult LoadFolder(string dir, string source, string? version, bool register = true)
    {
        var names = new List<string>();
        var errors = new List<string>();
        if (!Directory.Exists(dir)) return new([], []);
        IEnumerable<string> files;
        try { files = Directory.EnumerateFiles(dir, "*.md").Order(StringComparer.OrdinalIgnoreCase).ToList(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return new([], [$"describers {dir}: {ex.Message}"]); }
        foreach (var file in files)
        {
            var r = ParseFile(file, source, version);
            errors.AddRange(r.Errors);
            if (r.Describer is not { } d) continue;
            names.Add(d.Name);
            if (register) Register(d);
        }
        return new(names.ToArray(), errors.ToArray());
    }

    public sealed record ParseResult(PcDescriber? Describer, string[] Errors);

    private static ParseResult ParseFile(string file, string source, string? version)
    {
        var leaf = $"describer {System.IO.Path.GetFileName(file)}";
        try
        {
            var fi = new FileInfo(file);
            if (fi.Length > MaxFile) return new(null, [$"{leaf}: larger than {MaxFile / 1024} KB."]);
            if (CloudFiles.IsLink(fi)) return new(null, [$"{leaf}: a link; not loaded."]);
            return Parse(File.ReadAllText(file), System.IO.Path.GetFileNameWithoutExtension(file), leaf, $"{source} ({fi.Name})", version);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return new(null, [$"{leaf}: {ex.Message}"]);
        }
    }

    /// <summary>
    /// A Markdown describer: front matter between `---` lines (a YAML subset: `key: value`, `key: [a, b]`, quoted
    /// strings, numbers, true/false; comments with #), then the instructions. Unknown keys and bad values are errors
    /// naming the line; a file with errors is not registered.
    /// </summary>
    public static ParseResult Parse(string text, string defaultName, string leaf, string source, string? version)
    {
        var errors = new List<string>();
        var lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        var start = 0;
        while (start < lines.Length && lines[start].Trim().Length == 0) start++;
        var fields = new Dictionary<string, (object Value, int Line)>(StringComparer.OrdinalIgnoreCase);
        var body = 0;
        if (start < lines.Length && lines[start].TrimEnd() == "---")
        {
            var end = -1;
            for (var i = start + 1; i < lines.Length; i++)
            {
                if (lines[i].TrimEnd() == "---") { end = i; break; }
                var raw = StripComment(lines[i]);
                if (raw.Trim().Length == 0) continue;
                var m = Regex.Match(raw, @"^([A-Za-z][A-Za-z0-9]*)\s*:\s*(.*)$");
                if (!m.Success) { errors.Add($"{leaf}: expected 'key: value' (line {i + 1})"); continue; }
                var key = m.Groups[1].Value;
                if (fields.ContainsKey(key)) { errors.Add($"{leaf}: '{key}' is given twice (line {i + 1})"); continue; }
                if (ParseValue(m.Groups[2].Value.Trim(), out var value, out var error)) fields[key] = (value, i + 1);
                else errors.Add($"{leaf}: {key}: {error} (line {i + 1})");
            }
            if (end < 0) return new(null, [$"{leaf}: the front matter has no closing '---' (line {start + 1})"]);
            body = end + 1;
        }
        var instructions = string.Join("\n", lines.Skip(body)).Trim();

        string name = defaultName;
        string[] ext = [], prov = [], paths = [], contains = [];
        string kind = "", ver = "";
        string[] tools = [];
        var vision = false;
        int maxBytes = 0, priority = 0;
        foreach (var (key, (value, line)) in fields)
        {
            string? bad = null;
            switch (key.ToLowerInvariant())
            {
                case "name": if (value is string s) name = s; else bad = "must be text"; break;
                case "extension": ext = List(value).Select(e => e.TrimStart('.')).Where(e => e.Length > 0).ToArray(); break;
                case "provider": prov = List(value).ToArray(); break;
                case "path": paths = List(value).ToArray(); break;
                case "contains":
                    contains = List(value).ToArray();
                    bad = contains.Select(ContainsError).FirstOrDefault(e => e is not null);
                    break;
                case "kind":
                    if (value is string k && Kinds.FirstOrDefault(x => x.Equals(k, StringComparison.OrdinalIgnoreCase)) is { } kk) kind = kk;
                    else bad = "must be File, Folder or Item";
                    break;
                case "maxbytes":
                    if (value is long n && n is >= 1024 and <= Describe.MaxBytesLimit) maxBytes = (int)n;
                    else bad = $"must be a number from 1024 to {Describe.MaxBytesLimit}";
                    break;
                case "priority":
                    if (value is long p && p is >= -1000 and <= 1000) priority = (int)p;
                    else bad = "must be a number from -1000 to 1000";
                    break;
                case "version": ver = value is string vs ? vs : value.ToString() ?? ""; break;
                case "tools":
                    tools = List(value).Select(t => t.ToLowerInvariant()).Distinct().ToArray();
                    if (tools.FirstOrDefault(t => !ToolNames.Contains(t)) is { } unknown) bad = $"'{unknown}' is not a tool set: read";
                    break;
                case "vision":
                    if (value is string b && bool.TryParse(b, out var v)) vision = v;
                    else bad = "must be true or false";
                    break;
                default:
                    errors.Add($"{leaf}: unknown key '{key}' (name, extension, provider, path, contains, kind, maxBytes, priority, version, tools, vision) (line {line})");
                    continue;
            }
            if (bad is not null) errors.Add($"{leaf}: {key} {bad} (line {line})");
        }
        if (NameError(name) is { } ne) errors.Add($"{leaf}: {ne}");
        if (instructions.Length == 0) errors.Add($"{leaf}: no instructions after the front matter");
        if (instructions.Length > MaxInstructions) errors.Add($"{leaf}: the instructions are longer than {MaxInstructions} characters");
        if (errors.Count > 0) return new(null, errors.ToArray());
        if (ver.Length == 0) ver = AutoVersion(version, text);
        return new(new PcDescriber(name, ext, prov, paths, kind, null, instructions, maxBytes, priority, ver, source) { Tools = tools, Vision = vision, Contains = contains }.WithSections(), []);
    }

    private static IEnumerable<string> List(object v) => v is List<string> l ? l : [(string)v.ToString()!];

    /// <summary>A line without its # comment (outside quotes).</summary>
    private static string StripComment(string line)
    {
        char quote = '\0';
        for (var i = 0; i < line.Length; i++)
        {
            var c = line[i];
            if (quote != '\0') { if (c == quote) quote = '\0'; }
            else if (c is '\'' or '"') quote = c;
            else if (c == '#' && (i == 0 || char.IsWhiteSpace(line[i - 1]))) return line[..i];
        }
        return line;
    }

    /// <summary>A scalar (text, a whole number, true/false) or a `[a, b]` list of scalars as text.</summary>
    private static bool ParseValue(string s, out object value, out string error)
    {
        value = "";
        error = "";
        if (s.StartsWith('['))
        {
            if (!s.EndsWith(']')) { error = "a list must end with ']'"; return false; }
            var items = new List<string>();
            var inner = s[1..^1];
            var i = 0;
            while (i < inner.Length)
            {
                while (i < inner.Length && char.IsWhiteSpace(inner[i])) i++;
                if (i >= inner.Length) break;
                string item;
                if (inner[i] is '\'' or '"')
                {
                    var q = inner[i];
                    var close = inner.IndexOf(q, i + 1);
                    if (close < 0) { error = "a quoted item has no closing quote"; return false; }
                    item = inner[(i + 1)..close];
                    i = close + 1;
                    while (i < inner.Length && char.IsWhiteSpace(inner[i])) i++;
                }
                else
                {
                    var comma = inner.IndexOf(',', i);
                    item = (comma < 0 ? inner[i..] : inner[i..comma]).Trim();
                    i = comma < 0 ? inner.Length : comma;
                    if (item.IndexOfAny(['[', ']', '{', '}']) >= 0) { error = "nested lists are not supported"; return false; }
                }
                if (i < inner.Length)
                {
                    if (inner[i] != ',') { error = "list items are separated by ','"; return false; }
                    i++;
                }
                if (item.Length > 0) items.Add(item);
            }
            value = items;
            return true;
        }
        if (s.Length >= 2 && (s[0] == '\'' && s[^1] == '\'' || s[0] == '"' && s[^1] == '"')) { value = s[1..^1]; return true; }
        if (s.StartsWith('{') || s.StartsWith('|') || s.StartsWith('>')) { error = "only text, numbers, true/false and [a, b] lists are supported"; return false; }
        if (long.TryParse(s, System.Globalization.NumberStyles.AllowLeadingSign, System.Globalization.CultureInfo.InvariantCulture, out var n)) { value = n; return true; }
        value = s;
        return true;
    }

    // ---------------------------------------------------------------- facts scripts

    /// <summary>Runs in a pool runspace: the describer's -Facts with the path and its item (null when Get-Item fails).</summary>
    internal const string FactsScript = """
        param($__pcScript, $Path)
        $Item = $null
        try { $Item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $Path -Force -ErrorAction Stop | Select-Object -First 1 } catch { }
        & ([scriptblock]::Create($__pcScript)) $Path $Item
        """;

    /// <summary>What a -Facts script gave, read from its output (design §3.1).</summary>
    internal sealed record ScriptFacts(string? Summary, List<(string Label, string Value)> Rows, string? Markdown, string? Text,
        List<(string Title, string Text)> Parts, List<string> Images);

    internal static ScriptFacts ReadFacts(IEnumerable<PSObject> output)
    {
        var rows = new List<(string, string)>();
        var parts = new List<(string, string)>();
        var images = new List<string>();
        string? summary = null, markdown = null, text = null;
        foreach (var o in output)
        {
            if (o is null) continue;
            var b = o.BaseObject;
            if (b is IDictionary dict && Keys(dict).Any(k => k is "summary" or "rows" or "markdown" or "text" or "parts" or "images"))
            {
                foreach (DictionaryEntry e in dict)
                {
                    switch (e.Key?.ToString()?.ToLowerInvariant())
                    {
                        case "summary": summary = Plain(e.Value); break;
                        case "markdown": markdown = Plain(e.Value); break;
                        case "text": text = Plain(e.Value); break;
                        case "parts":
                            foreach (var item in Items(e.Value))
                            {
                                var po = PSObject.AsPSObject(item);
                                var pb = po.BaseObject is IDictionary pd ? pd : null;
                                var title = Plain(pb is not null ? pb["Title"] ?? pb["title"] : po.Properties["Title"]?.Value) ?? $"Part {parts.Count + 1}";
                                var ptext = Plain(pb is not null ? pb["Text"] ?? pb["text"] : po.Properties["Text"]?.Value);
                                if (!string.IsNullOrEmpty(ptext) && parts.Count < 50) parts.Add((Describe.OneLine(title), ptext));
                            }
                            break;
                        case "images":
                            foreach (var item in Items(e.Value))
                            {
                                var path = Plain(item is PSObject io && io.BaseObject is FileSystemInfo fsi ? fsi.FullName : item is FileSystemInfo fs ? fs.FullName : item);
                                if (!string.IsNullOrWhiteSpace(path) && images.Count < 16) images.Add(path);
                            }
                            break;
                        case "rows":
                            var rv = e.Value is PSObject pr ? pr.BaseObject : e.Value;
                            if (rv is IDictionary rd) foreach (DictionaryEntry r in rd) AddRow(rows, r.Key, r.Value);
                            else if (rv is not null) foreach (var p in PSObject.AsPSObject(rv).Properties) AddRow(rows, p.Name, p.Value);
                            break;
                    }
                }
            }
            else if (b is IDictionary d2) foreach (DictionaryEntry e in d2) AddRow(rows, e.Key, e.Value);
            else if (b is string s) summary ??= s;
            else foreach (var p in o.Properties) AddRow(rows, p.Name, p.Value);
        }
        return new(summary is null ? null : Describe.OneLine(summary), rows, markdown, text, parts, images);
    }

    /// <summary>A value as a list: an array or collection, else the value alone.</summary>
    private static IEnumerable<object?> Items(object? v)
    {
        var b = v is PSObject p ? p.BaseObject : v;
        if (b is null) return [];
        if (b is string || b is IDictionary) return [b];
        return b is IEnumerable e ? e.Cast<object?>() : [b];
    }

    private static IEnumerable<string> Keys(IDictionary d) => d.Keys.Cast<object?>().Select(k => k?.ToString()?.ToLowerInvariant() ?? "");

    private static string? Plain(object? v) => (v is PSObject p ? p.BaseObject : v)?.ToString();

    private static void AddRow(List<(string, string)> rows, object? label, object? value)
    {
        var l = Describe.OneLine(label?.ToString() ?? "");
        var v = PcColumns.Cell(value);
        if (l.Length > 0 && v.Length > 0 && rows.Count < 100) rows.Add((l, v));
    }
}

/// <summary>Register-PcDescriber: a describer for the explain viewer (Ctrl+Shift+F3), plugin API 1.4.</summary>
[Cmdlet(VerbsLifecycle.Register, "PcDescriber")]
public sealed class RegisterDescriberCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public string Name { get; set; } = "";

    /// <summary>File extensions, without the dot.</summary>
    [Parameter]
    public string[] Extension { get; set; } = [];

    /// <summary>Provider names (FileSystem, Archive for zip entries, a plugin drive's PcScript, Registry…).</summary>
    [Parameter]
    public string[] Provider { get; set; } = [];

    /// <summary>Wildcards against the target's full path.</summary>
    [Parameter]
    public string[] Path { get; set; } = [];

    /// <summary>Only a folder on disk that directly holds an item with one of these names (wildcards), API 1.20.</summary>
    [Parameter]
    public string[] Contains { get; set; } = [];

    [Parameter]
    [ValidateSet("File", "Folder", "Item")]
    public string Kind { get; set; } = "";

    /// <summary>param($Path, $Item): facts for the target; runs in the listing pool (10 s).</summary>
    [Parameter]
    public ScriptBlock? Facts { get; set; }

    /// <summary>Markdown for the model: what to look at, how to answer.</summary>
    [Parameter]
    public string Instructions { get; set; } = "";

    /// <summary>A Markdown file holding the instructions (a path relative to the current location, or $PcPlugin.Dir).</summary>
    [Parameter]
    public string InstructionsFile { get; set; } = "";

    /// <summary>The most of the file's text the model gets (lower than Settings' size only).</summary>
    [Parameter]
    [ValidateRange(1024, Describe.MaxBytesLimit)]
    public int MaxBytes { get; set; }

    [Parameter]
    [ValidateRange(-1000, 1000)]
    public int Priority { get; set; }

    /// <summary>Read: the model may read files of the target's project (read_file, list_dir, find_items).</summary>
    [Parameter]
    [ValidateSet("Read")]
    public string[] Tools { get; set; } = [];

    /// <summary>The describer wants images: an image target's own and the Images its -Facts returns (when the user turned vision on).</summary>
    [Parameter]
    public SwitchParameter Vision { get; set; }

    /// <summary>Part of the explain cache key; by default the plugin's version and a hash of the definition.</summary>
    [Parameter]
    public string Version { get; set; } = "";

    protected override void EndProcessing()
    {
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool"))) return;
        var name = Name.Trim();
        if (PcDescribers.NameError(name) is { } ne) Fail(ne, "PcDescriberName");
        var text = Instructions;
        if (InstructionsFile.Length > 0)
        {
            if (text.Length > 0) Fail("use -Instructions or -InstructionsFile, not both.", "PcDescriberInstructions");
            var file = GetUnresolvedProviderPathFromPSPath(InstructionsFile);
            if (!File.Exists(file)) Fail($"{file} not found.", "PcDescriberInstructions");
            text = File.ReadAllText(file);
        }
        text = text.Trim();
        if (text.Length == 0 && Facts is null) Fail("give -Instructions, -InstructionsFile or -Facts.", "PcDescriberEmpty");
        if (text.Length > PcDescribers.MaxInstructions) Fail($"the instructions are longer than {PcDescribers.MaxInstructions} characters.", "PcDescriberInstructions");
        var contains = Contains.Select(n => n.Trim()).Where(n => n.Length > 0).ToArray();
        if (contains.Select(PcDescribers.ContainsError).FirstOrDefault(e => e is not null) is { } ce) Fail($"-Contains: {ce}.", "PcDescriberContains");
        var plugin = SessionState.PSVariable.GetValue("PcPlugin");
        var info = (plugin is PSObject pw ? pw.BaseObject : plugin) as PluginInfo;
        var source = info is not null ? $"plugin {info.Name}" : "keys.ps1";
        var facts = Facts?.ToString();
        var version = Version.Trim().Length > 0 ? Version.Trim() : PcDescribers.AutoVersion(info?.Version, text, facts, string.Join(",", Extension), Kind, Vision ? "vision" : "", string.Join(",", contains));
        var noted = SessionState.PSVariable.GetValue("__pcTestDescribers");
        if ((noted is PSObject wrapped ? wrapped.BaseObject : noted) is List<string> list)
        {
            list.Add(name);
            return;
        }
        PcDescribers.Register(new PcDescriber(
            name,
            Extension.Select(e => e.Trim().TrimStart('.')).Where(e => e.Length > 0).ToArray(),
            Provider.Select(p => p.Trim()).Where(p => p.Length > 0).ToArray(),
            Path.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray(),
            Kind, facts, text, MaxBytes, Priority, version, source) { Tools = Tools.Select(t => t.ToLowerInvariant()).Distinct().ToArray(), Vision = Vision, Contains = contains }.WithSections());
    }

    private void Fail(string message, string id) =>
        ThrowTerminatingError(new ErrorRecord(new ArgumentException($"Register-PcDescriber: {message}"), id, ErrorCategory.InvalidArgument, Name));
}

/// <summary>Unregister-PcDescriber: drops a describer (a shipped plugin's, to use the built-in one again).</summary>
[Cmdlet(VerbsLifecycle.Unregister, "PcDescriber")]
public sealed class UnregisterDescriberCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public string Name { get; set; } = "";

    protected override void EndProcessing()
    {
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool"))) return;
        if (SessionState.PSVariable.GetValue("__pcTestDescribers") is not null) return;
        if (!PcDescribers.Unregister(Name.Trim()))
            ThrowTerminatingError(new ErrorRecord(new ArgumentException($"Unregister-PcDescriber: no describer named '{Name}'."), "PcDescriberUnknown", ErrorCategory.ObjectNotFound, Name));
    }
}

/// <summary>
/// Get-PcDescriber: the describers registered; with -Path, the one a target gets and why (a built-in one when none
/// matches), with the other candidates.
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcDescriber", DefaultParameterSetName = "List")]
[OutputType(typeof(PcDescriber), typeof(PcDescriberMatch))]
public sealed class GetDescriberCmdlet : PSCmdlet
{
    [Parameter(Position = 0, ParameterSetName = "List")]
    [SupportsWildcards]
    public string Name { get; set; } = "*";

    [Parameter(Mandatory = true, ParameterSetName = "Path", ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("FullName", "PSPath")]
    public string Path { get; set; } = "";

    protected override void ProcessRecord()
    {
        if (ParameterSetName == "List")
        {
            var w = new WildcardPattern(Name, WildcardOptions.IgnoreCase);
            foreach (var d in PcDescribers.Current.Where(d => w.IsMatch(d.Name)).OrderBy(d => d.Name, StringComparer.OrdinalIgnoreCase)) WriteObject(d);
            return;
        }
        var path = Paths.Plain(Path);
        string provider, kind;
        if (ArchivePath.TrySplit(path, out _, out var inner) && inner.Length > 0)
        {
            provider = "Archive";
            kind = "file";
        }
        else
        {
            var resolved = SessionState.Path.GetResolvedPSPathFromPSPath(path).FirstOrDefault()
                ?? throw new ItemNotFoundException($"Get-PcDescriber: {path} not found.");
            provider = resolved.Provider.Name;
            path = Paths.Plain(resolved.ProviderPath.Length > 0 && provider == "FileSystem" ? resolved.ProviderPath : resolved.Path);
            var container = InvokeProvider.Item.IsContainer(resolved.Path);
            kind = provider == "FileSystem" ? (container ? "folder" : "file") : (PcContentStores.TryGet(provider, out _) ? (container ? "folder" : "file") : "item");
        }
        var all = PcDescribers.Candidates(path, provider, kind, provider == "FileSystem" && kind == "folder" ? path : null).ToList();
        if (all.Count > 0)
        {
            var d = all[0];
            WriteObject(new PcDescriberMatch(path, provider, kind, d.Name, d.Source, PcDescribers.Why(d), all.Skip(1).Select(c => c.Name).ToArray()));
        }
        else WriteObject(new PcDescriberMatch(path, provider, kind, "(built-in)", "app", "no registered describer matches: the built-in one of its kind", []));
    }
}
