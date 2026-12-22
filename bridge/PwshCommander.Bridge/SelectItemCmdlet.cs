// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// Sets a panel's selection from PowerShell: files, folders, zip entries, provider items (registry keys…),
/// paths or plain names. Items of the panel's folder get selected; when none is there and all share one
/// folder, the panel goes to that folder first. Without input (or <c>@()</c>) it clears the selection.
/// -Cursor (API 1.17) puts the cursor on the first item of the panel's folder instead, the selection unchanged,
/// also on a file the panel has not listed yet (a command's new file: on the listing at the next prompt).
/// <code>Get-ChildItem | Where-Object Length -gt 100MB | Select-PcItem</code>
/// <code>$found | Select-PcItem -Other -Add</code>
/// </summary>
[Cmdlet(VerbsCommon.Select, "PcItem")]
public sealed class SelectPcItemCommand : PSCmdlet
{
    [Parameter(Position = 0, ValueFromPipeline = true)]
    [AllowNull, AllowEmptyCollection]
    // PSObject, not object: binding to object[] unwraps each item, and a PSCustomObject (a plugin drive's
    // items) keeps its notes, PSPath included, only on its wrapper.
    public PSObject[]? InputObject { get; set; }

    /// <summary>Select in the inactive panel instead of the active one.</summary>
    [Parameter]
    public SwitchParameter Other { get; set; }

    /// <summary>Add to the panel's selection instead of replacing it.</summary>
    [Parameter]
    public SwitchParameter Add { get; set; }

    /// <summary>
    /// Put the cursor on the first item that is in the panel's folder (no other folder is opened, nothing is
    /// selected); one the panel does not list yet gets the cursor when its next listing shows it (API 1.17).
    /// </summary>
    [Parameter]
    public SwitchParameter Cursor { get; set; }

    /// <summary>An item: its folder as a provider path (null = a bare name, of the panel's folder) and its name.</summary>
    private readonly record struct Target(string? Dir, string Name, string? OpenDir);

    private readonly List<Target> _items = new();

    protected override void ProcessRecord()
    {
        if (InputObject is null) return;
        foreach (var o in InputObject) Collect(o);
    }

    private void Collect(object? o)
    {
        var b = o is PSObject p ? p.BaseObject : o;
        if (b is null) return;
        if (b is IEnumerable list and not string and not IDictionary)
        {
            foreach (var x in list) Collect(x);
            return;
        }
        try
        {
            if (ToTarget(o as PSObject ?? PSObject.AsPSObject(b)) is { } t) _items.Add(t);
            else WriteError(new ErrorRecord(new ArgumentException($"Not an item with a path or name: {b}"), "NoPath", ErrorCategory.InvalidArgument, b));
        }
        catch (Exception ex) when (ex is not PipelineStoppedException)
        {
            WriteError(new ErrorRecord(ex, "BadPath", ErrorCategory.InvalidArgument, b));
        }
    }

    private Target? ToTarget(PSObject o)
    {
        switch (o.BaseObject)
        {
            case FileSystemInfo f:
                return FromPlain(Paths.Plain(f.FullName));
            case string s when s.Length == 0:
                return null;
            case string s when s.IndexOfAny(['\\', '/', ':']) < 0:
                return new Target(null, s, null);
            case string s:
                return FromPsPath(s);
        }
        if (o.TypeNames.Contains("PwshCommander.ArchiveEntry") && o.Properties["FullName"]?.Value is string full)
            return FromPlain(full);
        if (o.Properties["PSPath"]?.Value is string ps)
        {
            var t = FromPsPath(ps);
            // The panels list provider items by PSChildName (registry keys, environment variables…).
            return o.Properties["PSChildName"]?.Value is string child && child.Length > 0 ? t with { Name = child } : t;
        }
        return null;
    }

    /// <summary>A file-system path (or a zip entry's virtual path): split at its last separator.</summary>
    private static Target FromPlain(string path)
    {
        var p = path.TrimEnd('\\', '/');
        var i = p.LastIndexOfAny(['\\', '/']);
        var dir = i < 0 ? "" : p[..i];
        if (dir.Length == 2 && dir[1] == ':') dir += "\\";
        return new Target(dir, i < 0 ? p : p[(i + 1)..], dir);
    }

    /// <summary>A PowerShell path (relative, drive-qualified or provider-qualified) of any provider.</summary>
    private Target FromPsPath(string psPath)
    {
        var provPath = SessionState.Path.GetUnresolvedProviderPathFromPSPath(psPath, out var provider, out _);
        if (provider.Name == "FileSystem") return FromPlain(Paths.Plain(provPath));
        var p = provPath.TrimEnd('\\');
        var i = p.LastIndexOf('\\');
        var dir = i < 0 ? "" : p[..i];
        return new Target(dir, i < 0 ? p : p[(i + 1)..], DriveForm(provider, dir));
    }

    /// <summary>A provider path as the panels show it: through the drive with the longest matching root (HKCU:\Software).</summary>
    private string? DriveForm(ProviderInfo provider, string provPath)
    {
        PSDriveInfo? best = null;
        foreach (var d in SessionState.Drive.GetAllForProvider(provider.Name))
        {
            var root = d.Root.TrimEnd('\\');
            var match = root.Length == 0 || provPath.Equals(root, StringComparison.OrdinalIgnoreCase)
                || provPath.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase);
            if (match && (best is null || root.Length > best.Root.TrimEnd('\\').Length)) best = d;
        }
        if (best is null) return null;
        var rest = provPath[best.Root.TrimEnd('\\').Length..].TrimStart('\\');
        return best.Name + ":\\" + rest;
    }

    /// <summary>The panel's folder as a provider path, comparable with the items' folders.</summary>
    private string PanelDir(PanelState panel)
    {
        if (panel.Dir.Length == 0) return "";
        if (panel.Provider is "FileSystem" or "Archive") return panel.Dir.TrimEnd('\\', '/');
        try { return SessionState.Path.GetUnresolvedProviderPathFromPSPath(panel.Dir).TrimEnd('\\'); }
        catch { return panel.Dir.TrimEnd('\\'); }
    }

    protected override void EndProcessing()
    {
        var panel = Selection.Panel(Other);
        var here = PanelDir(panel);
        bool Here(Target t) => t.Dir is null || t.Dir.TrimEnd('\\', '/').Equals(here, StringComparison.OrdinalIgnoreCase);

        var inPanel = _items.Where(Here).ToList();
        if (Cursor)
        {
            // Quietly nothing when the item is elsewhere: the panel shows another folder.
            if (inPanel.Count == 0) return;
            Engine.Send(new { t = "select", side = Other ? "other" : "active", names = new[] { inPanel[0].Name }, dir = (string?)null, add = false, cursor = true });
            return;
        }
        string? dir = null;
        var chosen = inPanel;
        if (inPanel.Count == 0 && _items.Count > 0)
        {
            // None in the panel's folder: go to theirs when they share one.
            var dirs = _items.Select(t => t.OpenDir ?? "").Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            if (dirs.Count == 1 && dirs[0].Length > 0)
            {
                dir = dirs[0];
                chosen = _items;
            }
        }
        var skipped = _items.Count - chosen.Count;
        if (skipped > 0)
            WriteWarning($"{skipped} of {_items.Count} items are not in the panel's folder ({panel.Dir}) and were not selected.");

        Engine.Send(new
        {
            t = "select",
            side = Other ? "other" : "active",
            names = chosen.Select(x => x.Name).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
            dir,
            add = Add.IsPresent,
        });
    }
}
