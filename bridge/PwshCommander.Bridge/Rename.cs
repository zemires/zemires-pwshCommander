// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>
/// A multi-rename mask (#26), Total Commander's subset: literal text, [N] [E] [P] [G] with character ranges, the
/// counter [C], date and time letters [Y y M D h m s], case switches [U] [L] [F] [n], and [[] / []] for the
/// brackets. Parsed once; <see cref="Apply"/> builds one item's text.
/// </summary>
public sealed class RenameMask
{
    private abstract record Token;
    private sealed record Literal(string Text) : Token;
    /// <summary>[N] [E] [P] [G]: a part of the item, from character A (1-based, negative = from the end) to B, or Len characters.</summary>
    private sealed record Part(char Kind, int? A, bool Dash, int? B, int? Len) : Token;
    private sealed record Counter(long? Start, long? Step, int? Digits) : Token;
    private sealed record Date(string Letters) : Token;
    private sealed record CaseSwitch(char Mode) : Token;

    private static readonly Regex RangeRx = new(@"^(?<a>-?\d+)(?:(?<dash>-)(?<b>-?\d+)?|,(?<len>\d+))?$", RegexOptions.CultureInvariant);
    private static readonly Regex CounterRx = new(@"^C(?<start>-?\d+)?(?:\+(?<step>-?\d+))?(?::(?<digits>\d+))?$", RegexOptions.CultureInvariant);
    private static readonly Regex DateRx = new(@"^[YyMDhms]+$", RegexOptions.CultureInvariant);

    private readonly List<Token> _tokens;

    public string Text { get; }

    private RenameMask(string text, List<Token> tokens)
    {
        Text = text;
        _tokens = tokens;
    }

    /// <summary>The values a mask reads for one item.</summary>
    public sealed record Context(string Name, string Ext, string Parent, string Grandparent, long Counter, int Digits, long Step, long Start, int Index, DateTime Time);

    /// <summary>Parses a mask; a broken one throws ArgumentException naming the mask (what) and the position.</summary>
    public static RenameMask Parse(string text, string what)
    {
        text ??= "";
        var tokens = new List<Token>();
        var lit = new StringBuilder();
        var i = 0;
        while (i < text.Length)
        {
            var c = text[i];
            if (c == ']') throw new ArgumentException($"{what}: a ']' without '[' at position {i + 1} (write []] for the character).");
            if (c != '[')
            {
                lit.Append(c);
                i++;
                continue;
            }
            if (string.CompareOrdinal(text, i, "[[]", 0, 3) == 0) { lit.Append('['); i += 3; continue; }
            if (string.CompareOrdinal(text, i, "[]]", 0, 3) == 0) { lit.Append(']'); i += 3; continue; }
            var close = text.IndexOf(']', i + 1);
            var open = text.IndexOf('[', i + 1);
            if (close < 0 || (open >= 0 && open < close))
                throw new ArgumentException($"{what}: the '[' at position {i + 1} is not closed (write [[] for the character).");
            var inner = text[(i + 1)..close];
            if (lit.Length > 0) { tokens.Add(new Literal(lit.ToString())); lit.Clear(); }
            tokens.Add(Placeholder(inner, what, i + 1));
            i = close + 1;
        }
        if (lit.Length > 0) tokens.Add(new Literal(lit.ToString()));
        return new RenameMask(text, tokens);
    }

    private static Token Placeholder(string s, string what, int pos)
    {
        Exception Bad(string why) => new ArgumentException($"{what}: [{s}] at position {pos} {why}.");
        if (s is "U" or "L" or "F" or "n") return new CaseSwitch(s[0]);
        if (s.Length > 0 && s[0] is 'N' or 'E' or 'P' or 'G')
        {
            var r = s[1..];
            if (r.Length == 0) return new Part(s[0], null, false, null, null);
            var m = RangeRx.Match(r);
            if (!m.Success) throw Bad("is not a range (for example [N2-5], [N2,5], [N2-] or [N-3-])");
            var a = int.Parse(m.Groups["a"].Value, CultureInfo.InvariantCulture);
            if (a == 0) throw Bad("counts characters from 1");
            int? b = m.Groups["b"].Success ? int.Parse(m.Groups["b"].Value, CultureInfo.InvariantCulture) : null;
            if (b == 0) throw Bad("counts characters from 1");
            int? len = m.Groups["len"].Success ? int.Parse(m.Groups["len"].Value, CultureInfo.InvariantCulture) : null;
            return new Part(s[0], a, m.Groups["dash"].Success, b, len);
        }
        if (s.Length > 0 && s[0] == 'C')
        {
            var m = CounterRx.Match(s);
            if (!m.Success) throw Bad("is not a counter (for example [C], [C10+5:3])");
            long? L(string g) => m.Groups[g].Success ? long.Parse(m.Groups[g].Value, CultureInfo.InvariantCulture) : null;
            var digits = L("digits");
            if (digits is < 1 or > 18) throw Bad("has digits outside 1 to 18");
            return new Counter(L("start"), L("step"), (int?)digits);
        }
        if (DateRx.IsMatch(s)) return new Date(s);
        return s.Length == 0 ? throw Bad("is empty (write [[] for the character)") : throw Bad("is unknown");
    }

    /// <summary>The text of this mask for one item.</summary>
    public string Apply(Context x)
    {
        var sb = new StringBuilder();
        var mode = 'n';
        foreach (var t in _tokens)
        {
            if (t is CaseSwitch cs) { mode = cs.Mode; continue; }
            var s = t switch
            {
                Literal l => l.Text,
                Part p => Range(p.Kind switch { 'N' => x.Name, 'E' => x.Ext, 'P' => x.Parent, _ => x.Grandparent }, p),
                Counter c => CounterText((c.Start ?? x.Start) + x.Index * (c.Step ?? x.Step), c.Digits ?? x.Digits),
                Date d => DateText(d.Letters, x.Time),
                _ => "",
            };
            Append(sb, s, mode);
        }
        return sb.ToString();
    }

    private static string Range(string s, Part p)
    {
        if (p.A is not { } a) return s;
        var n = s.Length;
        int Pos(int v) => v > 0 ? v : n + v + 1;
        var start = Pos(a);
        var end = p.Len is { } len ? start + len - 1 : p.Dash ? (p.B is { } b ? Pos(b) : n) : start;
        start = Math.Max(start, 1);
        end = Math.Min(end, n);
        return start > end ? "" : s.Substring(start - 1, end - start + 1);
    }

    internal static string CounterText(long value, int digits) => value.ToString("D" + Math.Clamp(digits, 1, 18), CultureInfo.InvariantCulture);

    private static string DateText(string letters, DateTime t)
    {
        var sb = new StringBuilder();
        foreach (var c in letters)
            sb.Append(c switch
            {
                'Y' => t.ToString("yyyy", CultureInfo.InvariantCulture),
                'y' => t.ToString("yy", CultureInfo.InvariantCulture),
                'M' => t.ToString("MM", CultureInfo.InvariantCulture),
                'D' => t.ToString("dd", CultureInfo.InvariantCulture),
                'h' => t.ToString("HH", CultureInfo.InvariantCulture),
                'm' => t.ToString("mm", CultureInfo.InvariantCulture),
                _ => t.ToString("ss", CultureInfo.InvariantCulture),
            });
        return sb.ToString();
    }

    /// <summary>Appends s in a case mode: U upper, L lower, F first letter of each word upper, n as it is.</summary>
    internal static void Append(StringBuilder sb, string s, char mode)
    {
        foreach (var c in s)
        {
            sb.Append(mode switch
            {
                'U' => char.ToUpperInvariant(c),
                'L' => char.ToLowerInvariant(c),
                'F' => sb.Length == 0 || !char.IsLetterOrDigit(sb[^1]) ? char.ToUpperInvariant(c) : char.ToLowerInvariant(c),
                _ => c,
            });
        }
    }
}

public enum RenameStatus { Unchanged, Rename, Conflict, Invalid }

public enum RenameCase { Keep, Lower, Upper, Title, First }

/// <summary>One item of a rename plan: what Get-PcRenamePlan writes and the dialog's preview shows.</summary>
public sealed class RenamePlanItem
{
    public string Name { get; init; } = "";
    public string NewName { get; set; } = "";
    public RenameStatus Status { get; set; }
    public string? Message { get; set; }
    public string Path { get; init; } = "";

    internal bool IsDirectory;
    internal string Parent => System.IO.Path.GetDirectoryName(Path) ?? "";
    internal string NewPath => System.IO.Path.Combine(Parent, NewName);
}

/// <summary>What a rename does to each name: masks, search and replace, case, counter.</summary>
public sealed class RenameOptions
{
    public string NameMask { get; init; } = "[N]";
    public string ExtMask { get; init; } = "[E]";
    public string? Search { get; init; }
    public string? Replace { get; init; }
    public bool Regex { get; init; }
    public RenameCase Case { get; init; } = RenameCase.Keep;
    public long CounterStart { get; init; } = 1;
    public long CounterStep { get; init; } = 1;
    public int CounterDigits { get; init; } = 1;
}

/// <summary>Plans renames (masks → names → checks) and carries them out, swaps and rollback included.</summary>
public static class RenamePlanner
{
    private static readonly HashSet<string> Reserved = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
    };

    /// <summary>The plan for full paths in counter order, with the options' new names.</summary>
    public static List<RenamePlanItem> Plan(IEnumerable<string> paths, RenameOptions o)
    {
        var name = RenameMask.Parse(o.NameMask, "Name mask");
        var ext = RenameMask.Parse(o.ExtMask, "Extension mask");
        Regex? rx = null;
        string[] terms = [];
        if (!string.IsNullOrEmpty(o.Search))
        {
            if (o.Regex)
            {
                try { rx = new Regex(o.Search, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1)); }
                catch (ArgumentException ex) { throw new ArgumentException($"Search is not a valid regular expression: {ex.Message}"); }
            }
            else terms = o.Search.Split('|').Where(t => t.Length > 0).ToArray();
        }

        var items = new List<RenamePlanItem>();
        var index = 0;
        foreach (var path in Distinct(paths))
        {
            var leaf = System.IO.Path.GetFileName(path);
            var item = new RenamePlanItem { Path = path, Name = leaf, NewName = leaf };
            items.Add(item);
            var i = index++;
            FileSystemInfo info = Directory.Exists(path) ? new DirectoryInfo(path) : new FileInfo(path);
            if (!info.Exists || leaf.Length == 0)
            {
                Invalid(item, leaf.Length == 0 ? "a drive or share root cannot be renamed" : "not found");
                continue;
            }
            item.IsDirectory = info is DirectoryInfo;
            var parent = System.IO.Path.GetDirectoryName(path) ?? "";
            var ctx = new RenameMask.Context(
                System.IO.Path.GetFileNameWithoutExtension(leaf),
                System.IO.Path.GetExtension(leaf).TrimStart('.'),
                System.IO.Path.GetFileName(parent),
                System.IO.Path.GetFileName(System.IO.Path.GetDirectoryName(parent) ?? ""),
                o.CounterStart + i * o.CounterStep, o.CounterDigits, o.CounterStep, o.CounterStart, i, info.LastWriteTime);
            var n = name.Apply(ctx);
            var e = ext.Apply(ctx);
            var full = e.Length > 0 ? n + "." + e : n;
            try
            {
                if (rx is not null) full = rx.Replace(full, o.Replace ?? "");
                else foreach (var t in terms) full = full.Replace(t, o.Replace ?? "", StringComparison.OrdinalIgnoreCase);
            }
            catch (RegexMatchTimeoutException)
            {
                throw new ArgumentException("Search: the regular expression took too long.");
            }
            item.NewName = Cased(full, o.Case);
        }
        Check(items);
        return items;
    }

    /// <summary>A plan for given new names (path → new leaf name), checked like any plan: Undo-PcRename's.</summary>
    public static List<RenamePlanItem> PlanNames(IEnumerable<(string Path, string NewName)> pairs)
    {
        var items = new List<RenamePlanItem>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (path, newName) in pairs)
        {
            if (!seen.Add(path)) continue;
            var leaf = System.IO.Path.GetFileName(path);
            var item = new RenamePlanItem { Path = path, Name = leaf, NewName = newName };
            items.Add(item);
            if (Directory.Exists(path)) item.IsDirectory = true;
            else if (!File.Exists(path)) Invalid(item, "not found");
        }
        Check(items);
        return items;
    }

    private static IEnumerable<string> Distinct(IEnumerable<string> paths)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in paths)
        {
            var full = System.IO.Path.TrimEndingDirectorySeparator(System.IO.Path.GetFullPath(p));
            if (seen.Add(full)) yield return full;
        }
    }

    internal static string Cased(string s, RenameCase c)
    {
        switch (c)
        {
            case RenameCase.Lower: return s.ToLowerInvariant();
            case RenameCase.Upper: return s.ToUpperInvariant();
            case RenameCase.Title:
                // Each word of the name; the extension stays lower case (not ".Txt").
                var dot = s.LastIndexOf('.');
                var sb = new StringBuilder();
                RenameMask.Append(sb, dot > 0 ? s[..dot] : s, 'F');
                if (dot > 0) sb.Append(s[dot..].ToLowerInvariant());
                return sb.ToString();
            case RenameCase.First:
                return s.Length == 0 ? s : char.ToUpperInvariant(s[0]) + s[1..].ToLowerInvariant();
            default: return s;
        }
    }

    private static void Invalid(RenamePlanItem item, string message)
    {
        item.Status = RenameStatus.Invalid;
        item.Message = message;
    }

    /// <summary>Why a name cannot be a file or folder name on Windows, or null.</summary>
    public static string? NameProblem(string name)
    {
        if (name.Length == 0) return "the new name is empty";
        if (name is "." or "..") return "the new name cannot be . or ..";
        if (name.Length > 255) return "the new name is longer than 255 characters";
        foreach (var c in name)
        {
            if (c < 32) return "the new name has a control character";
            if ("<>:\"/\\|?*".Contains(c)) return $"the new name has the character {c}, which Windows does not allow";
        }
        if (name.EndsWith('.') || name.EndsWith(' ')) return "the new name ends with a dot or a space";
        var stem = name.Split('.')[0].TrimEnd(' ');
        if (Reserved.Contains(stem)) return $"{stem} is a name Windows reserves for a device";
        return null;
    }

    /// <summary>Statuses: unchanged, invalid names, two items on one name, a name that exists and stays.</summary>
    private static void Check(List<RenamePlanItem> items)
    {
        foreach (var it in items)
        {
            if (it.Status == RenameStatus.Invalid) continue;
            if (string.Equals(it.NewName, it.Name, StringComparison.Ordinal)) { it.Status = RenameStatus.Unchanged; continue; }
            if (NameProblem(it.NewName) is { } why) { Invalid(it, why); continue; }
            it.Status = RenameStatus.Rename;
        }
        // Old paths of the items that move away: their names are free once the run is done.
        var leaving = new HashSet<string>(items.Where(i => i.Status == RenameStatus.Rename).Select(i => i.Path), StringComparer.OrdinalIgnoreCase);
        var byTarget = items.Where(i => i.Status is RenameStatus.Rename or RenameStatus.Unchanged)
            .GroupBy(i => i.Status == RenameStatus.Rename ? i.NewPath : i.Path, StringComparer.OrdinalIgnoreCase);
        foreach (var g in byTarget)
        {
            var list = g.ToList();
            if (list.Count < 2) continue;
            foreach (var it in list.Where(i => i.Status == RenameStatus.Rename))
            {
                var other = list.First(o => !ReferenceEquals(o, it));
                it.Status = RenameStatus.Conflict;
                it.Message = other.Status == RenameStatus.Unchanged ? $"{other.Name} keeps this name" : $"{other.Name} gets the same name";
            }
        }
        foreach (var it in items.Where(i => i.Status == RenameStatus.Rename))
        {
            var target = it.NewPath;
            if (string.Equals(target, it.Path, StringComparison.OrdinalIgnoreCase) || leaving.Contains(target)) continue;
            if (File.Exists(target) || Directory.Exists(target))
            {
                it.Status = RenameStatus.Conflict;
                it.Message = $"{it.NewName} already exists";
            }
        }
    }

    /// <summary>The items that block a plan, as one message (the first five), or null.</summary>
    public static string? Problems(List<RenamePlanItem> plan)
    {
        var bad = plan.Where(i => i.Status is RenameStatus.Conflict or RenameStatus.Invalid).ToList();
        if (bad.Count == 0) return null;
        var head = string.Join("; ", bad.Take(5).Select(i => $"{i.Name} → {i.NewName}: {i.Message}"));
        return $"{bad.Count} of {plan.Count} items cannot be renamed, so nothing was renamed: {head}{(bad.Count > 5 ? "; …" : "")}";
    }

    /// <summary>A rename that failed: the done steps were undone (Restored), or some could not be.</summary>
    public sealed class RenameFailedException(string message, Exception inner) : IOException(message, inner);

    /// <summary>
    /// Renames the plan's Rename items: per folder, deepest first; items whose new name is another item's old name
    /// (swaps, chains) or only differs in case go through a temporary name first. On a failure every step done is
    /// undone in reverse order. Returns (old path, new path) per item, new paths as they are after the whole run
    /// (a child's path follows its renamed folder).
    /// </summary>
    public static List<(string From, string To)> Apply(List<RenamePlanItem> plan, Action<int, int>? progress = null)
    {
        if (Problems(plan) is { } p) throw new InvalidOperationException(p);
        var todo = plan.Where(i => i.Status == RenameStatus.Rename).ToList();
        var journal = new List<(string From, string To)>();
        var steps = 0;
        var total = todo.Count;
        void Move(string from, string to)
        {
            if (Directory.Exists(from)) Directory.Move(from, to);
            else File.Move(from, to, false);
            journal.Add((from, to));
            progress?.Invoke(++steps, total);
        }
        var groups = todo.GroupBy(i => i.Parent, StringComparer.OrdinalIgnoreCase)
            .OrderByDescending(g => g.Key.Count(c => c == '\\'));
        try
        {
            foreach (var g in groups)
            {
                var olds = new HashSet<string>(g.Select(i => i.Name), StringComparer.OrdinalIgnoreCase);
                var viaTemp = g.Where(i => olds.Contains(i.NewName)).ToList();
                var temps = new Dictionary<RenamePlanItem, string>();
                foreach (var it in viaTemp)
                {
                    string tmp;
                    do tmp = System.IO.Path.Combine(it.Parent, $"{it.Name}.pcren-{Guid.NewGuid().ToString("N")[..8]}");
                    while (File.Exists(tmp) || Directory.Exists(tmp));
                    Move(it.Path, tmp);
                    temps[it] = tmp;
                    total++;
                }
                foreach (var it in g.Where(i => !temps.ContainsKey(i))) Move(it.Path, it.NewPath);
                foreach (var (it, tmp) in temps) Move(tmp, it.NewPath);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            var failed = new List<string>();
            for (var k = journal.Count - 1; k >= 0; k--)
            {
                var (from, to) = journal[k];
                try
                {
                    if (Directory.Exists(to)) Directory.Move(to, from);
                    else File.Move(to, from, false);
                }
                catch (Exception undo) when (undo is IOException or UnauthorizedAccessException)
                {
                    failed.Add($"{to} ({undo.Message})");
                }
            }
            var done = failed.Count == 0
                ? journal.Count == 0 ? "Nothing was renamed." : "The renames done before it were undone."
                : $"These could not be renamed back: {string.Join("; ", failed)}.";
            throw new RenameFailedException($"Renaming failed: {ex.Message} {done}", ex);
        }

        // New paths after the run: an item inside a renamed folder moved with it. Folders in the order they were
        // renamed (deepest first), one pass: each one's old path still has the old names of the folders above it.
        var folders = todo.Where(i => i.IsDirectory).Select(i => (Old: i.Path, New: i.NewPath))
            .OrderByDescending(f => f.Old.Count(c => c == '\\')).ToList();
        string After(string path)
        {
            foreach (var (o, n) in folders)
                if (path.StartsWith(o + "\\", StringComparison.OrdinalIgnoreCase)) path = n + path[o.Length..];
            return path;
        }
        return todo.Select(i => (i.Path, After(i.NewPath))).ToList();
    }
}

/// <summary>Undo logs of multi-rename runs: one JSON file per run, the newest 20 kept.</summary>
public static class RenameUndo
{
    public const int Keep = 20;

    public static string Folder =>
        Environment.GetEnvironmentVariable("PWSHCMD_RENAME_UNDO_DIR") is { Length: > 0 } d
            ? d
            : System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "pwshCommander", "rename-undo");

    public sealed record Pair(string From, string To);
    public sealed record Log(DateTime Time, List<Pair> Items);

    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };

    public static string Write(List<(string From, string To)> done)
    {
        var dir = Folder;
        Directory.CreateDirectory(dir);
        var now = DateTime.Now;
        var name = now.ToString("yyyyMMdd-HHmmss-fff", CultureInfo.InvariantCulture);
        var path = System.IO.Path.Combine(dir, name + ".json");
        for (var n = 2; File.Exists(path); n++) path = System.IO.Path.Combine(dir, $"{name}-{n}.json");
        File.WriteAllText(path, JsonSerializer.Serialize(new Log(now, done.Select(d => new Pair(d.From, d.To)).ToList()), Json));
        foreach (var old in Files().Skip(Keep))
        {
            try { File.Delete(old); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
        return path;
    }

    /// <summary>The logs, newest first.</summary>
    public static List<string> Files() =>
        Directory.Exists(Folder)
            ? Directory.GetFiles(Folder, "*.json").OrderByDescending(f => System.IO.Path.GetFileName(f), StringComparer.Ordinal).ToList()
            : [];

    public static Log Read(string path) =>
        JsonSerializer.Deserialize<Log>(File.ReadAllText(path), Json) ?? throw new InvalidDataException($"{path} is not a rename log.");
}
