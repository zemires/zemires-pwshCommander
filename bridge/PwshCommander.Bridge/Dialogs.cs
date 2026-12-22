// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Collections.Concurrent;
using System.Management.Automation;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// Show-PcDialog: a plugin's form. The app draws it; this keeps the dialog (its scriptblocks as text, its items as
/// plain objects) until OK or Cancel. Preview and OK run the scriptblocks in the background lane (the Lister's pool,
/// which loads the plugins), so they see the plugin's functions and their parameters only, never the user's
/// session; OK's text is then typed in the session like any command.
/// </summary>
internal static class Dialogs
{
    internal const int MaxRows = 1000;
    /// <summary>A preview row's state (its PcState property or key), which colours it; not shown as a column.</summary>
    internal const string StateColumn = "PcState";
    private static readonly string[] States = ["error", "warning", "changed", "muted"];
    internal const int MaxColumns = 8;
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(10);

    internal sealed record Field(string Name, string Type, object? Default);

    internal sealed record Entry(string? Preview, string Command, object[] Items, Field[] Fields);

    private static readonly ConcurrentDictionary<string, Entry> Open = new();

    internal static string Add(Entry e)
    {
        var id = Guid.NewGuid().ToString("N")[..12];
        Open[id] = e;
        return id;
    }

    private static Entry Get(string id) =>
        Open.TryGetValue(id, out var e) ? e : throw new InvalidOperationException($"Show-PcDialog: no dialog '{id}' (it was closed).");

    internal static object Close(string id)
    {
        Open.TryRemove(id, out _);
        return new { };
    }

    /// <summary>The values the app sent, by field name (case-insensitive); a missing one is the field's default.</summary>
    internal static Hashtable Values(Entry e, JsonElement m)
    {
        var sent = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        if (m.TryGetProperty("values", out var v) && v.ValueKind == JsonValueKind.Object)
            foreach (var p in v.EnumerateObject()) sent[p.Name] = p.Value;
        var values = new Hashtable(StringComparer.OrdinalIgnoreCase);
        foreach (var f in e.Fields)
        {
            values[f.Name] = !sent.TryGetValue(f.Name, out var x) ? f.Default : f.Type switch
            {
                "bool" => x.ValueKind == JsonValueKind.True || (x.ValueKind == JsonValueKind.String && bool.TryParse(x.GetString(), out var b) && b),
                "number" => x.ValueKind == JsonValueKind.Number ? x.GetDouble()
                    : double.TryParse(x.ValueKind == JsonValueKind.String ? x.GetString() : null, System.Globalization.NumberStyles.Float,
                        System.Globalization.CultureInfo.InvariantCulture, out var d) ? d : f.Default,
                _ => x.ValueKind == JsonValueKind.String ? x.GetString() ?? "" : x.ToString(),
            };
        }
        return values;
    }

    /// <summary>Runs a dialog's scriptblock text in the pool with $Values, $Items and $AsJob.</summary>
    private static System.Collections.ObjectModel.Collection<PSObject> Run(Lister lister, string text, Hashtable values, object[] items, bool asJob, int? first) =>
        lister.Invoke(ps =>
        {
            ps.AddScript(first is { } n
                ? "param($__pcText, $Values, $Items, $AsJob) & ([scriptblock]::Create($__pcText)) $Values $Items $AsJob | Select-Object -First " + n
                : "param($__pcText, $Values, $Items, $AsJob) & ([scriptblock]::Create($__pcText)) $Values $Items $AsJob");
            ps.AddArgument(text).AddArgument(values).AddArgument(items).AddArgument(asJob);
        }, Timeout, $"The dialog's script was stopped after {Timeout.TotalSeconds:0} s.");

    internal static object Preview(Lister lister, JsonElement m)
    {
        var e = Get(Str(m, "dialog"));
        if (e.Preview is null) throw new InvalidOperationException("Show-PcDialog: this dialog has no -Preview.");
        var rows = Run(lister, e.Preview, Values(e, m), e.Items, false, MaxRows + 1);
        return Table(rows.Where(r => r is not null).ToList());
    }

    /// <summary>OK: the text -Command builds (its output lines), to be typed in the session. The dialog is gone afterwards.</summary>
    internal static string Command(Lister lister, JsonElement m)
    {
        var id = Str(m, "dialog");
        var e = Get(id);
        var asJob = m.TryGetProperty("asJob", out var j) && j.ValueKind == JsonValueKind.True;
        var lines = Run(lister, e.Command, Values(e, m), e.Items, asJob, null)
            .Where(o => o is not null).Select(o => o.ToString()).Where(s => !string.IsNullOrWhiteSpace(s)).ToList();
        if (lines.Count == 0) throw new InvalidOperationException("Show-PcDialog: the dialog's -Command returned no text (the command was empty).");
        Open.TryRemove(id, out _);
        return string.Join("\n", lines);
    }

    /// <summary>Preview rows as text: strings and numbers as one Value column, dictionaries by key, objects by property.</summary>
    internal static object Table(List<PSObject> rows)
    {
        var more = rows.Count > MaxRows;
        if (more) rows = rows.Take(MaxRows).ToList();
        if (rows.Count == 0) return new { columns = Array.Empty<string>(), rows = Array.Empty<string[]>(), more };
        var first = rows[0];
        string[] columns;
        Func<PSObject, string, object?> cell;
        if (first.BaseObject is string || first.BaseObject.GetType().IsPrimitive || first.BaseObject is decimal or DateTime)
        {
            return new { columns = new[] { "Value" }, rows = rows.Select(r => new[] { Text(r.BaseObject) }).ToArray(), more };
        }
        bool Shown(string name) => !string.Equals(name, StateColumn, StringComparison.OrdinalIgnoreCase);
        if (first.BaseObject is IDictionary d)
        {
            columns = d.Keys.Cast<object>().Select(k => k.ToString() ?? "").Where(Shown).Take(MaxColumns).ToArray();
            cell = (r, c) => r.BaseObject is IDictionary rd ? rd[c] : r.Properties[c]?.Value;
        }
        else
        {
            var display = first.Members["PSStandardMembers"]?.Value is PSMemberSet ms
                && ms.Members["DefaultDisplayPropertySet"] is PSPropertySet set ? set.ReferencedPropertyNames.ToArray() : null;
            columns = (display ?? first.Properties.Select(p => p.Name).Where(n => !n.StartsWith("PS", StringComparison.Ordinal)).ToArray())
                .Where(Shown).Take(MaxColumns).ToArray();
            cell = (r, c) => r.BaseObject is IDictionary rd ? rd[c] : SafeValue(r, c);
        }
        var table = rows.Select(r => columns.Select(c => Text(cell(r, c))).ToArray()).ToArray();
        var states = rows.Select(r => State(r.BaseObject is IDictionary rd ? rd[StateColumn] : SafeValue(r, StateColumn))).ToArray();
        return states.Any(s => s is not null) ? new { columns, rows = table, more, states } : new { columns, rows = table, more };
    }

    /// <summary>A row state the app knows (error, warning, changed, muted), or null.</summary>
    private static string? State(object? v)
    {
        var s = (v is PSObject p ? p.BaseObject : v)?.ToString()?.Trim().ToLowerInvariant();
        return s is not null && States.Contains(s) ? s : null;
    }

    private static object? SafeValue(PSObject r, string name)
    {
        try { return r.Properties[name]?.Value; }
        catch (Exception ex) { return ex.Message; }
    }

    private static string Text(object? v)
    {
        var s = v switch { null => "", PSObject p => p.BaseObject?.ToString() ?? "", _ => v.ToString() ?? "" };
        s = s.Replace("\r\n", " ").Replace('\n', ' ').Replace('\r', ' ');
        return s.Length > 500 ? s[..500] + "…" : s;
    }

    private static string Str(JsonElement m, string name) =>
        m.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : throw new ArgumentException($"missing field '{name}'");

    /// <summary>
    /// An item as the pool may use it: .NET objects as they are, a PSCustomObject as a copy of its note
    /// properties, never a PSObject whose script members belong to the user's session.
    /// </summary>
    internal static object Plain(object o)
    {
        var b = o is PSObject p ? p.BaseObject : o;
        if (b is PSCustomObject && o is PSObject src)
        {
            var copy = new PSObject();
            foreach (var prop in src.Properties)
            {
                if (prop is not PSNoteProperty) continue;
                copy.Properties.Add(new PSNoteProperty(prop.Name, prop.Value is PSObject v && v.BaseObject is not PSCustomObject ? v.BaseObject : prop.Value));
            }
            return copy;
        }
        return b;
    }
}

/// <summary>
/// Show-PcDialog -Title -Fields @(@{Name; Type; Label; Default; Options; Min; Max; Folder; Inline; Insert}) [-Preview {…}]
/// -Command {…} [-Items] [-Job] [-OkLabel]: shows a form in the app and returns at once. -Preview's rows show as a
/// table (a row's PcState colours it); on
/// OK, -Command's text is typed in the session. Both get param($Values, $Items, $AsJob) and run as text in the
/// background lane: only the plugin's functions are there, no variables of the session or closures.
/// </summary>
[Cmdlet(VerbsCommon.Show, "PcDialog")]
public sealed class ShowDialogCmdlet : PSCmdlet
{
    private static readonly string[] Types = ["text", "bool", "choice", "number", "path", "multiline"];

    [Parameter(Mandatory = true)] public string Title { get; set; } = "";
    [Parameter(Mandatory = true)] public Hashtable[] Fields { get; set; } = [];
    [Parameter] public ScriptBlock? Preview { get; set; }
    [Parameter(Mandatory = true)] public ScriptBlock Command { get; set; } = null!;
    /// <summary>What $Items is in the scriptblocks; default: $sel (the selection, or the cursor item).</summary>
    [Parameter] public PSObject[]? Items { get; set; }
    /// <summary>The command supports $AsJob: Shift+Enter (As job) passes $true.</summary>
    [Parameter] public SwitchParameter Job { get; set; }
    [Parameter] public string OkLabel { get; set; } = "OK";

    protected override void EndProcessing()
    {
        var fields = new List<Dictionary<string, object?>>();
        var kept = new List<Dialogs.Field>();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < Fields.Length; i++)
        {
            var h = new Hashtable(Fields[i], StringComparer.OrdinalIgnoreCase);
            var name = h["Name"] is { } n ? (n is PSObject pn ? pn.BaseObject : n).ToString()?.Trim() ?? "" : "";
            if (name.Length == 0) Fail($"field {i + 1} has no Name.");
            if (!names.Add(name)) Fail($"the field name '{name}' is used twice.");
            var typeText = h["Type"] is { } t ? t.ToString()!.Trim() : "Text";
            var type = typeText.ToLowerInvariant();
            if (!Types.Contains(type)) Fail($"field '{name}': unknown Type '{typeText}' (Text, Bool, Choice, Number, Path or Multiline).");
            var label = h["Label"] is { } l && l.ToString() is { Length: > 0 } ls ? ls : name;
            var f = new Dictionary<string, object?> { ["name"] = name, ["label"] = label, ["type"] = type };
            object? def;
            switch (type)
            {
                case "bool":
                    def = h["Default"] is { } bd && LanguagePrimitives.IsTrue(bd);
                    break;
                case "number":
                    double? min = h["Min"] is { } mn ? LanguagePrimitives.ConvertTo<double>(mn) : null;
                    double? max = h["Max"] is { } mx ? LanguagePrimitives.ConvertTo<double>(mx) : null;
                    var num = h["Default"] is { } nd ? LanguagePrimitives.ConvertTo<double>(nd) : min ?? 0;
                    if (min is { } a && num < a) num = a;
                    if (max is { } z && num > z) num = z;
                    def = num;
                    if (min is not null) f["min"] = min;
                    if (max is not null) f["max"] = max;
                    break;
                case "choice":
                    var options = h["Options"] is { } o
                        ? (LanguagePrimitives.GetEnumerable(o)?.Cast<object>() ?? [o]).Select(x => x?.ToString() ?? "").Where(x => x.Length > 0).ToArray()
                        : [];
                    if (options.Length == 0) Fail($"field '{name}': a Choice needs Options.");
                    var wanted = h["Default"]?.ToString();
                    def = options.FirstOrDefault(x => string.Equals(x, wanted, StringComparison.OrdinalIgnoreCase)) ?? options[0];
                    f["options"] = options;
                    break;
                default:
                    def = h["Default"]?.ToString() ?? "";
                    if (type == "path" && h["Folder"] is { } fo && LanguagePrimitives.IsTrue(fo)) f["folder"] = true;
                    break;
            }
            f["default"] = def;
            if (h["Inline"] is { } inl && LanguagePrimitives.IsTrue(inl))
            {
                if (i == 0) Fail($"field '{name}': the first field cannot be Inline (it goes on the line of the field before it).");
                f["inline"] = true;
            }
            if (h["Insert"] is { } ins)
            {
                if (type is not ("text" or "multiline")) Fail($"field '{name}': Insert works on Text and Multiline fields.");
                var entries = new List<Dictionary<string, string>>();
                var insBase = ins is PSObject pins ? pins.BaseObject : ins;
                // One entry may be a hashtable on its own: never enumerate its keys as entries.
                IEnumerable<object> list = insBase is IDictionary ? new[] { insBase } : LanguagePrimitives.GetEnumerable(ins)?.Cast<object>() ?? new[] { ins };
                foreach (var x in list)
                {
                    var b = x is PSObject px ? px.BaseObject : x;
                    string text, lbl;
                    if (b is IDictionary e)
                    {
                        var eh = new Hashtable(e, StringComparer.OrdinalIgnoreCase);
                        text = eh["Text"]?.ToString() ?? "";
                        lbl = eh["Label"]?.ToString() is { Length: > 0 } el ? el : text;
                    }
                    else text = lbl = b?.ToString() ?? "";
                    if (text.Length == 0) Fail($"field '{name}': an Insert entry has no Text.");
                    entries.Add(new() { ["text"] = text, ["label"] = lbl });
                }
                if (entries.Count > 0) f["insert"] = entries;
            }
            fields.Add(f);
            kept.Add(new Dialogs.Field(name, type, def));
        }

        var items = Items ?? Selected();
        var id = Dialogs.Add(new Dialogs.Entry(Preview?.ToString(), Command.ToString(), items.Where(x => x is not null).Select(Dialogs.Plain).ToArray(), kept.ToArray()));
        Engine.Send(new { t = "dialog", id, title = Title, fields, preview = Preview is not null, job = Job.IsPresent, ok = OkLabel });
    }

    private PSObject[] Selected()
    {
        var sel = SessionState.PSVariable.GetValue("sel");
        if (sel is null) return [];
        return (LanguagePrimitives.GetEnumerable(sel)?.Cast<object>() ?? [sel]).Where(x => x is not null).Select(PSObject.AsPSObject).ToArray();
    }

    private void Fail(string message) =>
        ThrowTerminatingError(new ErrorRecord(new ArgumentException("Show-PcDialog: " + message), "PcDialogField", ErrorCategory.InvalidArgument, null));
}
