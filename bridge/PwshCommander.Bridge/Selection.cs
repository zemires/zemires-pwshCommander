// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>Snapshot of one panel as last reported by the app.</summary>
internal sealed record PanelState(string Dir, string Provider, string[] Selected, string? Cursor)
{
    public static readonly PanelState Empty = new("", "", Array.Empty<string>(), null);

    /// <summary>TC semantics: the selection, or the item under the cursor when nothing is selected.</summary>
    public string[] Effective => Selected.Length > 0 ? Selected : Cursor is null ? Array.Empty<string>() : new[] { Cursor };

    public static PanelState From(JsonElement e)
    {
        string S(string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
        var sel = e.TryGetProperty("selected", out var a) && a.ValueKind == JsonValueKind.Array
            ? a.EnumerateArray().Select(x => x.GetString() ?? "").Where(x => x.Length > 0).ToArray()
            : Array.Empty<string>();
        var cur = S("cursor");
        return new PanelState(S("dir"), S("provider"), sel, cur.Length == 0 ? null : cur);
    }
}

/// <summary>
/// A variable whose value is computed when read. Selection changes on every keystroke;
/// computing on read keeps that free and never touches the runspace from the pipe thread.
/// </summary>
internal sealed class LazyVariable : PSVariable
{
    private readonly Func<object?> _get;

    public LazyVariable(string name, string description, Func<object?> get)
        : base(name, null, ScopedItemOptions.AllScope)
    {
        _get = get;
        Description = description;
    }

    public override object? Value
    {
        get => _get();
        set { /* read-only from the user's point of view; assignments are ignored */ }
    }
}

internal static class Selection
{
    private static volatile PanelState _active = PanelState.Empty;
    private static volatile PanelState _other = PanelState.Empty;
    /// <summary>The selection the running command was started with; null when nothing pinned one.</summary>
    private static volatile Pair? _pinned;

    /// <summary>Both panels as a request carries them (SelectionPair in protocol.ts).</summary>
    internal sealed record Pair(PanelState Active, PanelState Other)
    {
        public static Pair From(JsonElement e) => new(
            e.TryGetProperty("active", out var a) ? PanelState.From(a) : PanelState.Empty,
            e.TryGetProperty("other", out var o) ? PanelState.From(o) : PanelState.Empty);
    }

    /// <summary>What the variables read: the running command's own selection, else the live one.</summary>
    private static PanelState Active => _pinned?.Active ?? _active;
    private static PanelState Other => _pinned?.Other ?? _other;

    /// <summary>
    /// The variables read <paramref name="pair"/> until Unpin: a command that waited, or runs for long, must not
    /// work on what is selected meanwhile. null: the live selection.
    /// </summary>
    internal static void Pin(Pair? pair) => _pinned = pair;

    internal static void Unpin() => _pinned = null;

    public static void Update(JsonElement msg)
    {
        if (msg.TryGetProperty("active", out var a)) _active = PanelState.From(a);
        if (msg.TryGetProperty("other", out var o)) _other = PanelState.From(o);
    }

    /// <summary>Both panels in the shape Update reads: the elevated helper gets the same selection variables.</summary>
    internal static object Snapshot() => new { active = Dto(Active), other = Dto(Other) };

    /// <summary>The active or the inactive panel as last reported, never a pinned one (Select-PcItem matches items against its folder).</summary>
    internal static PanelState Panel(bool other) => other ? _other : _active;

    private static object Dto(PanelState p) => new { dir = p.Dir, provider = p.Provider, selected = p.Selected, cursor = p.Cursor };

    private static object? ToItem(string path, string provider)
    {
        if (provider == "FileSystem")
        {
            if (Directory.Exists(path)) return new DirectoryInfo(path);
            if (File.Exists(path)) return new FileInfo(path);
        }
        return path;
    }

    private static object[] Items(PanelState p) => p.Effective.Select(x => ToItem(x, p.Provider)!).ToArray();

    public static void Register(PSVariableIntrinsics vars)
    {
        void Add(string name, string desc, Func<object?> get) => vars.Set(new LazyVariable(name, desc, get));

        Add("sel", "pwshCommander: selected items of the active panel (or the item under the cursor)", () => Items(Active));
        Add("selPaths", "pwshCommander: full paths of $sel", () => Active.Effective);
        Add("cur", "pwshCommander: item under the cursor in the active panel",
            () => Active is { Cursor: { } cursor } p ? ToItem(cursor, p.Provider) : null);
        Add("other", "pwshCommander: selected items of the inactive panel (or its cursor item)", () => Items(Other));
        Add("otherPaths", "pwshCommander: full paths of $other", () => Other.Effective);
        Add("target", "pwshCommander: directory of the inactive panel (copy/move target)", () => Other.Dir);
        Add("source", "pwshCommander: directory of the active panel", () => Active.Dir);
    }
}
