// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;
using System.Management.Automation.Provider;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>
/// A plugin's drive (Register-PcDrive): the scriptblocks that list its folders and change its items. Each runspace
/// that loads the plugin (the main session, every listing runspace, the administrator helper) registers its own,
/// so the scriptblocks always run in the runspace that created them. The root is the drive's name and a separator,
/// so a provider path's first segment names its drive (<c>Demo\sub</c> is <c>Demo:\sub</c>). The separator matters:
/// PowerShell strips the root from provider paths as a plain prefix, so a root <c>Demo</c> would turn the folder
/// <c>Demo:\Demos</c> into <c>s</c>.
/// </summary>
public sealed class PcDriveInfo : PSDriveInfo
{
    public PcDriveInfo(string name, ProviderInfo provider, string description)
        : base(name, provider, name + "\\", description, null) { }

    public ScriptBlock List { get; internal set; } = ScriptBlock.Create("");
    public ScriptBlock? Item { get; internal set; }
    public ScriptBlock? Remove { get; internal set; }
    public ScriptBlock? Rename { get; internal set; }
    public ScriptBlock? NewItem { get; internal set; }
    public ScriptBlock? Copy { get; internal set; }
    /// <summary>param($Path): the item's text for the viewer (F3): a string, or an object with Text and Language.</summary>
    public ScriptBlock? Read { get; internal set; }
    /// <summary>A toolbar icon name or a glyph, for the drive menu.</summary>
    public string Icon { get; internal set; } = "";
    /// <summary>How often a panel showing the drive re-lists it; zero = never.</summary>
    public TimeSpan Refresh { get; internal set; }
    /// <summary>The plugin that registered it ($PcPlugin.Name while it loaded), or ''.</summary>
    public string Plugin { get; internal set; } = "";

    /// <summary>The panel operations it supports: remove (F8), rename (Shift+F6), newItem (F7), copy (F5), read (F3).</summary>
    public string[] Ops =>
        new (string op, ScriptBlock? sb)[] { ("remove", Remove), ("rename", Rename), ("newItem", NewItem), ("copy", Copy), ("read", Read) }
            .Where(x => x.sb is not null).Select(x => x.op).ToArray();

    /// <summary>What a listing reports about the drive (Listing.pcDrive).</summary>
    internal object Describe() => new { name = Name, ops = Ops, refresh = (long)Refresh.TotalMilliseconds };

    /// <summary>
    /// The viewer's text for an item (F3): runs -Read on the calling pipeline thread (the runspace that registered
    /// the drive) and returns { Text, Language }. Throws when the drive has no -Read, the path is the root or a
    /// folder, or -Read gives nothing.
    /// </summary>
    public PSObject? ReadItem(string providerPath)
    {
        var rel = string.Join('\\', ScriptDriveProvider.Split(providerPath).Skip(1));
        // No -Read, the root, or a -Read that gives nothing: the viewer shows the item's properties instead.
        if (Read is null || rel.Length == 0) return null;
        string? text = null, language = null;
        foreach (var o in Read.Invoke(rel))
        {
            if (o?.BaseObject is null) continue;
            if (o.BaseObject is string s) { text = text is null ? s : text + "\n" + s; continue; }
            var t = o.Properties["Text"]?.Value;
            if (t is null && o.BaseObject is System.Collections.IDictionary dict) { t = dict["Text"]; language ??= dict["Language"]?.ToString(); }
            else language ??= o.Properties["Language"]?.Value?.ToString();
            text = t?.ToString() ?? o.ToString();
            break;
        }
        if (text is null) return null;
        var r = new PSObject();
        r.Properties.Add(new PSNoteProperty("Text", text));
        r.Properties.Add(new PSNoteProperty("Language", string.IsNullOrWhiteSpace(language) ? null : language.Trim().ToLowerInvariant()));
        return r;
    }
}

/// <summary>
/// The provider behind every plugin drive. It holds no state: each call finds its drive (by the path's first
/// segment) and runs that drive's scriptblocks on the calling pipeline thread.
/// </summary>
[CmdletProvider(ProviderName, ProviderCapabilities.ShouldProcess)]
public sealed class ScriptDriveProvider : NavigationCmdletProvider
{
    public const string ProviderName = "PcScript";

    private static volatile HashSet<string> _reserved = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// The main session's drives of other providers, set before it loads the plugins (init.ps1). Register-PcDrive
    /// refuses these names in every runspace of the process, so the listing pool never shows a plugin drive where
    /// the session has another drive of that name.
    /// </summary>
    public static void ReserveNames(string[] names) => _reserved = new HashSet<string>(names ?? [], StringComparer.OrdinalIgnoreCase);

    internal static bool IsReserved(string name) => _reserved.Contains(name);

    // ---- paths ----

    /// <summary>The drive a provider path is on and the path inside it ('' = the root, else a\b).</summary>
    private (PcDriveInfo? Drive, string Rel) Resolve(string path)
    {
        var parts = Split(path);
        if (parts.Length == 0) return (PSDriveInfo as PcDriveInfo, "");
        return (FindDrive(parts[0]), string.Join('\\', parts.Skip(1)));
    }

    internal static string[] Split(string? path)
    {
        if (string.IsNullOrEmpty(path)) return [];
        var p = path.Replace('/', '\\');
        var q = p.IndexOf("::", StringComparison.Ordinal);
        if (q >= 0) p = p[(q + 2)..];
        var parts = p.Split('\\', StringSplitOptions.RemoveEmptyEntries);
        // A drive-qualified path (Demo:\sub): the drive name without its colon.
        if (parts.Length > 0 && parts[0].EndsWith(':')) parts[0] = parts[0][..^1];
        return parts;
    }

    private PcDriveInfo? FindDrive(string name)
    {
        if (PSDriveInfo is PcDriveInfo d && d.Name.Equals(name, StringComparison.OrdinalIgnoreCase)) return d;
        try { return SessionState.Drive.Get(name) as PcDriveInfo; }
        catch (System.Management.Automation.DriveNotFoundException) { return null; }
    }

    private static string Full(PcDriveInfo d, string rel) => rel.Length == 0 ? d.Name : d.Name + "\\" + rel;

    private static string ParentRel(string rel)
    {
        var i = rel.LastIndexOf('\\');
        return i < 0 ? "" : rel[..i];
    }

    private static string Leaf(string rel) => rel[(rel.LastIndexOf('\\') + 1)..];

    // ---- items ----

    /// <summary>A drive scriptblock's output, without nulls. Throws what the scriptblock throws.</summary>
    private static List<PSObject> Run(ScriptBlock sb, params object?[] args)
    {
        var result = new List<PSObject>();
        foreach (var o in sb.Invoke(args))
            if (o is not null && o.BaseObject is not null) result.Add(o);
        return result;
    }

    internal static string? NameOf(PSObject o) => o.Properties["Name"]?.Value?.ToString() is { Length: > 0 } n ? n : null;

    internal static bool IsContainer(PSObject o) =>
        LanguagePrimitives.IsTrue(o.Properties["IsContainer"]?.Value) || LanguagePrimitives.IsTrue(o.Properties["PSIsContainer"]?.Value);

    /// <summary>The items in a folder, those with a usable name only.</summary>
    private static IEnumerable<(string Name, PSObject Item)> Children(PcDriveInfo d, string rel)
    {
        foreach (var o in Run(d.List, rel))
            if (NameOf(o) is { } n && !n.Contains('\\')) yield return (n, o);
    }

    /// <summary>The item at a path inside the drive (not the root): from -Item, else by listing its parent.</summary>
    private static PSObject? FindItem(PcDriveInfo d, string rel)
    {
        if (d.Item is not null) return Run(d.Item, rel).FirstOrDefault();
        var leaf = Leaf(rel);
        return Children(d, ParentRel(rel)).FirstOrDefault(c => c.Name.Equals(leaf, StringComparison.OrdinalIgnoreCase)).Item;
    }

    protected override bool IsValidPath(string path) => true;

    protected override bool ItemExists(string path)
    {
        var (d, rel) = Resolve(path);
        if (d is null) return false;
        if (rel.Length == 0) return true;
        try { return FindItem(d, rel) is not null; }
        catch { return false; }
    }

    protected override bool IsItemContainer(string path)
    {
        var (d, rel) = Resolve(path);
        if (d is null) return false;
        if (rel.Length == 0) return true;
        try { return FindItem(d, rel) is { } item && IsContainer(item); }
        catch { return false; }
    }

    protected override bool HasChildItems(string path) => IsItemContainer(path);

    protected override void GetItem(string path)
    {
        var (d, rel) = Resolve(path);
        if (d is null) { WriteError(NotFound(path)); return; }
        if (rel.Length == 0)
        {
            WriteItemObject(new PSObject(new { d.Name, d.Description, IsContainer = true }), d.Name, true);
            return;
        }
        try
        {
            if (FindItem(d, rel) is { } item) WriteItemObject(item, Full(d, rel), IsContainer(item));
            else WriteError(NotFound(path));
        }
        catch (Exception ex) { WriteError(Failed(ex, "PcDriveItem", path)); }
    }

    /// <summary>
    /// How deep -Recurse goes at most. A -List that ignores $Path (or a tree with cycles) would otherwise recurse
    /// until the stack overflows, which ends pwsh.
    /// </summary>
    internal const int MaxDepth = 64;

    protected override void GetChildItems(string path, bool recurse) => Walk(path, recurse ? MaxDepth : 0, names: false);

    protected override void GetChildItems(string path, bool recurse, uint depth) =>
        Walk(path, recurse ? (int)Math.Min(depth, MaxDepth) : 0, names: false);

    protected override void GetChildNames(string path, ReturnContainers returnContainers) => Walk(path, 0, names: true);

    /// <summary>Lists a folder, and with levels &gt; 0 its subfolders that many levels down, without recursion.</summary>
    private void Walk(string path, int levels, bool names)
    {
        var (d, root) = Resolve(path);
        if (d is null) { WriteError(NotFound(path)); return; }
        var stack = new Stack<(string Rel, int Level)>();
        stack.Push((root, 0));
        var capped = false;
        while (stack.Count > 0)
        {
            var (rel, level) = stack.Pop();
            List<(string Name, PSObject Item)> children;
            try { children = Children(d, rel).ToList(); }
            catch (Exception ex) { WriteError(Failed(ex, "PcDriveList", Full(d, rel))); continue; }
            var below = new List<string>();
            foreach (var (name, item) in children)
            {
                if (Stopping) return;
                var childRel = rel.Length == 0 ? name : rel + "\\" + name;
                var container = IsContainer(item);
                WriteItemObject(names ? name : item, Full(d, childRel), container);
                if (!container) continue;
                if (level < levels) below.Add(childRel);
                else if (levels == MaxDepth && !capped)
                {
                    capped = true;
                    WriteError(new ErrorRecord(new InvalidOperationException(
                            $"{d.Name}: stopped listing below {MaxDepth} levels of folders ({d.Name}:\\{childRel}); the drive's -List may not use its $Path."),
                        "PcDriveTooDeep", ErrorCategory.LimitsExceeded, Full(d, childRel)));
                }
            }
            // Depth first, in listing order.
            for (var i = below.Count - 1; i >= 0; i--) stack.Push((below[i], level + 1));
        }
    }
    // ---- operations: Remove-Item, Rename-Item, New-Item, Copy-Item within the provider ----

    /// <summary>Runs one of the drive's operation scriptblocks; a missing one is an error naming the parameter.</summary>
    private void Operation(string path, Func<PcDriveInfo, ScriptBlock?> pick, string verb, string param, string action, Func<PcDriveInfo, string, object?[]> args)
    {
        var (d, rel) = Resolve(path);
        if (d is null) { WriteError(NotFound(path)); return; }
        if (pick(d) is not { } sb) { WriteError(Missing(d, verb, param)); return; }
        // The root is the whole drive: a plugin matching paths by prefix would remove or rename everything.
        if (rel.Length == 0 && param is "Remove" or "Rename")
        {
            WriteError(new ErrorRecord(new InvalidOperationException($"{d.Name}: the root of a plugin drive cannot be {(param == "Remove" ? "removed" : "renamed")}."),
                "PcDriveRoot", ErrorCategory.InvalidOperation, path));
            return;
        }
        if (!ShouldProcess(d.Name + ":\\" + rel, action)) return;
        try { Run(sb, args(d, rel)); }
        catch (Exception ex) { WriteError(Failed(ex, "PcDrive" + param, path)); }
    }

    protected override void RemoveItem(string path, bool recurse) =>
        Operation(path, d => d.Remove, "remove", "Remove", "Remove", (_, rel) => [rel]);

    protected override void RenameItem(string path, string newName) =>
        Operation(path, d => d.Rename, "rename", "Rename", $"Rename to {newName}", (_, rel) => [rel, newName]);

    protected override void NewItem(string path, string itemTypeName, object newItemValue) =>
        Operation(path, d => d.NewItem, "create", "NewItem", "Create", (_, rel) => [rel, itemTypeName, newItemValue]);

    protected override void CopyItem(string path, string copyPath, bool recurse) =>
        Operation(path, d => d.Copy, "copy", "Copy", $"Copy to {copyPath}", (_, rel) => [rel, DrivePath(copyPath)]);

    /// <summary>A provider path as a drive path: Demo\sub is Demo:\sub.</summary>
    internal static string DrivePath(string providerPath)
    {
        var parts = Split(providerPath);
        return parts.Length == 0 ? providerPath : parts[0] + ":\\" + string.Join('\\', parts.Skip(1));
    }

    internal static ErrorRecord Missing(PcDriveInfo d, string verb, string param) =>
        new(new NotSupportedException($"{d.Name}: cannot {verb} items (the plugin gave no -{param})."),
            "PcDriveNo" + param, ErrorCategory.NotImplemented, d.Name);

    // ---- errors ----

    private static ErrorRecord NotFound(string path) =>
        new(new ItemNotFoundException($"Cannot find path '{path}' because it does not exist."), "PathNotFound", ErrorCategory.ObjectNotFound, path);

    internal static ErrorRecord Failed(Exception ex, string id, object target)
    {
        var inner = ex is RuntimeException { ErrorRecord: { } er } ? er.Exception : ex is MethodInvocationException { InnerException: { } ie } ? ie : ex;
        return new ErrorRecord(inner, id, ErrorCategory.InvalidOperation, target);
    }
}

/// <summary>
/// <c>Copy-PcDriveItem</c>: copies items of a plugin drive with its <c>-Copy</c> scriptblock (F5). Copy-Item cannot,
/// since it refuses a destination in another provider. The destination reaches the plugin as a full path:
/// a file-system path (<c>C:\dir</c>), a plugin drive path (<c>Demo:\dir</c>), or as typed for other providers.
/// </summary>
[Cmdlet(VerbsCommon.Copy, "PcDriveItem", SupportsShouldProcess = true)]
public sealed class CopyDriveItemCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    public string Destination { get; set; } = "";

    protected override void ProcessRecord()
    {
        var dest = Target();
        foreach (var p in LiteralPath)
        {
            string providerPath;
            ProviderInfo provider;
            try { providerPath = SessionState.Path.GetUnresolvedProviderPathFromPSPath(p, out provider, out _); }
            catch (Exception ex) { WriteError(ScriptDriveProvider.Failed(ex, "PcDriveCopy", p)); continue; }
            if (provider.Name != ScriptDriveProvider.ProviderName)
            {
                WriteError(new ErrorRecord(new ArgumentException($"'{p}' is not on a plugin drive: use Copy-Item or Copy-PcItem."),
                    "PcDriveCopyNotDrive", ErrorCategory.InvalidArgument, p));
                continue;
            }
            var parts = ScriptDriveProvider.Split(providerPath);
            PcDriveInfo? d = null;
            try { d = parts.Length > 0 ? SessionState.Drive.Get(parts[0]) as PcDriveInfo : null; }
            catch (System.Management.Automation.DriveNotFoundException) { }
            if (d is null)
            {
                WriteError(new ErrorRecord(new ItemNotFoundException($"Cannot find the drive of '{p}'."), "PcDriveCopyNoDrive", ErrorCategory.ObjectNotFound, p));
                continue;
            }
            if (d.Copy is null) { WriteError(ScriptDriveProvider.Missing(d, "copy", "Copy")); continue; }
            var rel = string.Join('\\', parts.Skip(1));
            if (!ShouldProcess(d.Name + ":\\" + rel, $"Copy to {dest}")) continue;
            try { d.Copy.Invoke(rel, dest); }
            catch (Exception ex) { WriteError(ScriptDriveProvider.Failed(ex, "PcDriveCopy", p)); }
        }
    }

    /// <summary>The destination as the plugin gets it: a full file-system or plugin drive path, else as typed.</summary>
    private string Target()
    {
        try
        {
            var path = SessionState.Path.GetUnresolvedProviderPathFromPSPath(Destination, out var provider, out _);
            if (provider.Name == "FileSystem") return path;
            if (provider.Name == ScriptDriveProvider.ProviderName) return ScriptDriveProvider.DrivePath(path);
        }
        catch { /* as typed */ }
        return Destination;
    }
}

/// <summary>
/// <c>Register-PcDrive</c>: a drive whose folders a plugin lists with scriptblocks. Called by the plugin's entry
/// script, so it runs in every runspace that loads the plugin; registering a name again updates that drive in place.
/// </summary>
[Cmdlet(VerbsLifecycle.Register, "PcDrive")]
public sealed class RegisterDriveCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [ValidatePattern("^[A-Za-z][A-Za-z0-9_]*$")]
    public string Name { get; set; } = "";

    /// <summary><c>param($Path)</c>: the items of the folder $Path ('' = the root): objects with a Name.</summary>
    [Parameter(Mandatory = true)]
    public ScriptBlock List { get; set; } = null!;

    /// <summary><c>param($Path)</c>: the one item at $Path. Optional: else its parent is listed.</summary>
    [Parameter] public ScriptBlock? Item { get; set; }
    /// <summary><c>param($Path)</c>: deletes the item (F8, Remove-Item).</summary>
    [Parameter] public ScriptBlock? Remove { get; set; }
    /// <summary><c>param($Path, $NewName)</c>: renames the item (Shift+F6, Rename-Item).</summary>
    [Parameter] public ScriptBlock? Rename { get; set; }
    /// <summary><c>param($Path, $ItemType, $Value)</c>: creates the item at $Path (F7, New-Item).</summary>
    [Parameter] public ScriptBlock? NewItem { get; set; }
    /// <summary><c>param($Path, $Destination)</c>: copies the item to $Destination, a path in any provider (F5, Copy-PcDriveItem).</summary>
    [Parameter] public ScriptBlock? Copy { get; set; }
    /// <summary><c>param($Path)</c>: the item's text for the viewer (F3): a string, or @{ Text; Language } (API 1.3).</summary>
    [Parameter] public ScriptBlock? Read { get; set; }

    [Parameter] public string Description { get; set; } = "";
    [Parameter] public string Icon { get; set; } = "";

    /// <summary>Re-list interval while a panel shows the drive: seconds, a TimeSpan, or text such as 2s, 500ms, 1m.</summary>
    [Parameter] public object? Refresh { get; set; }

    protected override void ProcessRecord()
    {
        var refresh = ParseRefresh(Refresh);
        var plugin = (SessionState.PSVariable.GetValue("PcPlugin") as PSObject)?.BaseObject as PluginInfo
                     ?? SessionState.PSVariable.GetValue("PcPlugin") as PluginInfo;
        PSDriveInfo? existing = null;
        try { existing = SessionState.Drive.GetAtScope(Name, "global"); }
        catch (System.Management.Automation.DriveNotFoundException) { }
        catch (ProviderNotFoundException) { }

        // A drive of another provider in the user's session (profile, startup.ps1): the listing pool and the
        // admin helper have none, and must not show the plugin's drive under a name the session uses otherwise.
        if (existing is null && ScriptDriveProvider.IsReserved(Name))
        {
            ThrowTerminatingError(new ErrorRecord(
                new InvalidOperationException($"A drive named {Name}: exists already in the session."),
                "PcDriveExists", ErrorCategory.ResourceExists, Name));
            return;
        }
        PcDriveInfo drive;
        if (existing is PcDriveInfo d) drive = d;
        else if (existing is not null)
        {
            ThrowTerminatingError(new ErrorRecord(
                new InvalidOperationException($"A drive named {Name}: exists already (provider {existing.Provider.Name})."),
                "PcDriveExists", ErrorCategory.ResourceExists, Name));
            return;
        }
        else
        {
            var provider = SessionState.Provider.GetOne(ScriptDriveProvider.ProviderName);
            drive = new PcDriveInfo(Name, provider, Description);
            Set(drive, refresh, plugin);
            SessionState.Drive.New(drive, "global");
            Track();
            return;
        }
        drive.Description = Description;
        Set(drive, refresh, plugin);
        Track();
    }

    private void Set(PcDriveInfo d, TimeSpan refresh, PluginInfo? plugin)
    {
        d.List = List;
        d.Item = Item;
        d.Remove = Remove;
        d.Rename = Rename;
        d.NewItem = NewItem;
        d.Copy = Copy;
        d.Read = Read;
        d.Icon = Icon;
        d.Refresh = refresh;
        d.Plugin = plugin?.Name ?? "";
    }

    /// <summary>__pcImportPlugins drops the plugin drives no plugin registered again.</summary>
    private void Track()
    {
        var v = SessionState.PSVariable.GetValue("__pcDrivesRegistered");
        if ((v is PSObject p ? p.BaseObject : v) is HashSet<string> set) set.Add(Name);
    }

    internal static TimeSpan ParseRefresh(object? value)
    {
        var v = value is PSObject p ? p.BaseObject : value;
        TimeSpan t;
        switch (v)
        {
            case null: return TimeSpan.Zero;
            case TimeSpan ts: t = ts; break;
            case string s when Regex.Match(s.Trim(), @"^(\d+(?:\.\d+)?)\s*(ms|s|m)?$", RegexOptions.IgnoreCase) is { Success: true } m:
                var n = double.Parse(m.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture);
                t = m.Groups[2].Value.ToLowerInvariant() switch
                {
                    "ms" => TimeSpan.FromMilliseconds(n),
                    "m" => TimeSpan.FromMinutes(n),
                    _ => TimeSpan.FromSeconds(n),
                };
                break;
            case string s when TimeSpan.TryParse(s, System.Globalization.CultureInfo.InvariantCulture, out var parsed): t = parsed; break;
            case IConvertible c and not string: t = TimeSpan.FromSeconds(c.ToDouble(System.Globalization.CultureInfo.InvariantCulture)); break;
            default: throw new ArgumentException($"-Refresh: '{v}' is not an interval (seconds, a TimeSpan, or text such as 2s, 500ms, 1m).");
        }
        if (t <= TimeSpan.Zero) return TimeSpan.Zero;
        return t < TimeSpan.FromMilliseconds(500) ? TimeSpan.FromMilliseconds(500) : t;
    }
}
