// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32;

namespace PwshCommander.Bridge;

/// <summary>A folder the hotlist (Ctrl+D) offers: group (section), display name, path, icon name (TOOLBAR_ICONS).</summary>
public sealed record HotlistFolder(string Group, string Name, string Path, string Icon);

/// <summary>
/// The hotlist's common folders and the entries plugins compute (Add-PcHotlistItem -Items). Only folders that
/// exist are listed. Known folders come from SHGetKnownFolderPath, so redirected ones (OneDrive's folder backup)
/// give their real place.
/// </summary>
internal static class Hotlist
{
    /// <summary>Entries of one -Items scriptblock, and all of them together, stop after this long.</summary>
    public static readonly TimeSpan Budget = TimeSpan.FromSeconds(3);
    /// <summary>At most this many entries per -Items scriptblock.</summary>
    public const int MaxItems = 50;

    private static readonly (string Group, string Name, Guid Id, string Icon)[] Known =
    [
        ("Folders", "Home", new("5E6C858F-0E22-4760-9AFE-EA3317B67173"), "home"),
        ("Folders", "Desktop", new("B4BFCC3A-DB2C-424C-B029-7FE99A87C641"), "monitor"),
        ("Folders", "Documents", new("FDD39AD0-238F-46AF-ADB4-6C85480369C7"), "fileText"),
        ("Folders", "Downloads", new("374DE290-123F-4565-9164-39C4925E467B"), "download"),
        ("Folders", "Pictures", new("33E28130-4E1E-4676-835A-98395C3BC3BB"), "image"),
        ("Folders", "Music", new("4BD8D571-6D19-48D3-BE97-422220080E43"), "music"),
        ("Folders", "Videos", new("18989B1D-99B5-455B-841C-AB7C74E4DDFC"), "video"),
    ];

    private static readonly Guid RoamingAppData = new("3EB685DB-65F9-4CF6-A03A-E3EF65729F3D");
    private static readonly Guid LocalAppData = new("F1B32785-6FBA-4FCF-9D55-7B8E7F157091");
    private static readonly Guid ProgramData = new("62AB5D82-FDC1-4DC3-A9DD-070D1D495D97");
    private static readonly Guid Documents = new("FDD39AD0-238F-46AF-ADB4-6C85480369C7");
    private static readonly Guid Profile = new("5E6C858F-0E22-4760-9AFE-EA3317B67173");

    /// <summary>Folder names that usually hold source code, under the profile and at the root of fixed drives.</summary>
    private static readonly string[] SourceNames = [@"source\repos", "source", "src", "repos", "dev", "code", "projects", "git"];
    private const int MaxSourceRoots = 8;

    private const uint KfFlagDontVerify = 0x4000;

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, PreserveSig = false)]
    private static extern string SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid rfid, uint dwFlags, IntPtr hToken);

    private static string? KnownPath(Guid id)
    {
        try { return SHGetKnownFolderPath(id, KfFlagDontVerify, IntPtr.Zero); }
        catch { return null; }
    }

    /// <summary>
    /// The common folders: Windows' own, OneDrive (personal, business accounts and synced libraries), system, PowerShell
    /// and pwshCommander's folders, and source code roots. <paramref name="scriptsPath"/> is the agent's scripts folder
    /// ('' = the default, %APPDATA%\pwshCommander\scripts).
    /// </summary>
    public static List<HotlistFolder> Folders(string scriptsPath)
    {
        var list = new List<HotlistFolder>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void Add(string group, string name, string? path, string icon)
        {
            if (string.IsNullOrWhiteSpace(path)) return;
            path = Trim(path);
            try { if (!Directory.Exists(path)) return; }
            catch { return; }
            if (seen.Add(group + "|" + path)) list.Add(new HotlistFolder(group, name, path, icon));
        }

        foreach (var (group, name, id, icon) in Known) Add(group, name, KnownPath(id), icon);

        foreach (var (name, path) in OneDrive()) Add("OneDrive", name, path, "cloud");

        Add("System", "Temp", System.IO.Path.GetTempPath(), "clock");
        Add("System", "AppData", KnownPath(RoamingAppData), "settings");
        Add("System", "Local AppData", KnownPath(LocalAppData), "settings");
        Add("System", "ProgramData", KnownPath(ProgramData), "settings");

        if (KnownPath(Documents) is { } docs) Add("PowerShell", "Profile", System.IO.Path.Combine(docs, "PowerShell"), "terminal");
        foreach (var m in (Environment.GetEnvironmentVariable("PSModulePath") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            Add("PowerShell", "Modules", m, "package");

        var app = AppFolder();
        Add("pwshCommander", "Settings", app, "settings");
        Add("pwshCommander", "Plugins", Environment.GetEnvironmentVariable("PWSHCMD_PLUGINS") is { Length: > 0 } p ? p : System.IO.Path.Combine(app, "plugins"), "package");
        Add("pwshCommander", "Agent scripts", scriptsPath.Length > 0 ? scriptsPath : System.IO.Path.Combine(app, "scripts"), "code");

        var roots = new List<string>();
        foreach (var root in SourceRoots())
        {
            if (roots.Count >= MaxSourceRoots) break;
            // source\repos is listed before source: the folder above one already there adds nothing.
            if (roots.Any(r => r.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase))) continue;
            var before = list.Count;
            Add("Source", root, root, "git");
            if (list.Count > before) roots.Add(root);
        }
        return list;
    }

    /// <summary>%APPDATA%\pwshCommander: the folder of the user's keys.ps1, else the default place.</summary>
    private static string AppFolder()
    {
        var keys = Environment.GetEnvironmentVariable("PWSHCMD_KEYS");
        if (!string.IsNullOrEmpty(keys) && System.IO.Path.GetDirectoryName(keys) is { Length: > 0 } dir) return dir;
        return System.IO.Path.Combine(KnownPath(RoamingAppData) ?? Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "pwshCommander");
    }

    /// <summary>
    /// OneDrive's folders from its accounts (HKCU\Software\Microsoft\OneDrive\Accounts): Personal and Business1…n
    /// (UserFolder), and each business account's synced SharePoint libraries (Tenants\&lt;name&gt;: one value per folder).
    /// Named like Explorer shows them: the folder's own name ("OneDrive - Contoso").
    /// </summary>
    internal static IEnumerable<(string Name, string Path)> OneDrive()
    {
        var found = new List<(string, string)>();
        try
        {
            using var accounts = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\OneDrive\Accounts");
            if (accounts is null) return found;
            var names = accounts.GetSubKeyNames()
                .Where(n => n.Equals("Personal", StringComparison.OrdinalIgnoreCase) || n.StartsWith("Business", StringComparison.OrdinalIgnoreCase))
                .OrderBy(n => n.Equals("Personal", StringComparison.OrdinalIgnoreCase) ? 0 : 1).ThenBy(n => n, StringComparer.OrdinalIgnoreCase);
            foreach (var n in names)
            {
                using var account = accounts.OpenSubKey(n);
                if (account?.GetValue("UserFolder") is string folder && folder.Length > 0)
                    found.Add((Leaf(folder, n.Equals("Personal", StringComparison.OrdinalIgnoreCase) ? "OneDrive" : "OneDrive (" + n + ")"), folder));
                using var tenants = account?.OpenSubKey("Tenants");
                if (tenants is null) continue;
                foreach (var t in tenants.GetSubKeyNames())
                {
                    using var tenant = tenants.OpenSubKey(t);
                    if (tenant is null) continue;
                    foreach (var library in tenant.GetValueNames())
                        if (library.Length > 0 && System.IO.Path.IsPathRooted(library)) found.Add((Leaf(library, t), library));
                }
            }
        }
        catch { /* no OneDrive, or a key we cannot read */ }
        return found;
    }

    /// <summary>Folders named like source roots, under the profile first, then at the root of fixed drives.</summary>
    private static IEnumerable<string> SourceRoots()
    {
        if (KnownPath(Profile) is { } home)
            foreach (var n in SourceNames) yield return System.IO.Path.Combine(home, n);
        DriveInfo[] drives;
        try { drives = DriveInfo.GetDrives(); }
        catch { yield break; }
        foreach (var d in drives)
        {
            bool fixedDrive;
            try { fixedDrive = d.DriveType == DriveType.Fixed && d.IsReady; }
            catch { fixedDrive = false; }
            if (!fixedDrive) continue;
            foreach (var n in SourceNames) yield return System.IO.Path.Combine(d.RootDirectory.FullName, n);
        }
    }

    private static string Leaf(string path, string fallback)
    {
        var leaf = System.IO.Path.GetFileName(Trim(path));
        return string.IsNullOrEmpty(leaf) ? fallback : leaf;
    }

    /// <summary>Without a trailing separator, except a root's (C:\).</summary>
    private static string Trim(string path)
    {
        var t = path.Trim().TrimEnd('\\', '/');
        return t.Length == 0 || t.EndsWith(':') ? t + "\\" : t;
    }

    // ---------------------------------------------------------------- Add-PcHotlistItem -Items

    /// <summary>
    /// Runs each -Items scriptblock (text) in the listing pool, which has the plugins loaded, with
    /// <see cref="Budget"/> for all of them together. Each gives its entries or the error that stopped it.
    /// </summary>
    public static object Items(Lister lister, JsonElement m)
    {
        var scripts = m.TryGetProperty("scripts", out var s) && s.ValueKind == JsonValueKind.Array
            ? s.EnumerateArray().Select(x => x.ValueKind == JsonValueKind.String ? x.GetString() ?? "" : throw new ArgumentException("field 'scripts' must be an array of strings")).ToArray()
            : throw new ArgumentException("field 'scripts' must be an array of strings");
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var results = new List<object>();
        foreach (var script in scripts)
        {
            var left = Budget - clock.Elapsed;
            if (left <= TimeSpan.Zero)
            {
                results.Add(new { items = Array.Empty<object>(), error = $"Stopped: the hotlist's entries took over {Budget.TotalSeconds:0} s." });
                continue;
            }
            try
            {
                var output = lister.Invoke(ps =>
                {
                    ps.AddScript("param($__pcText) & ([scriptblock]::Create($__pcText)) | Select-Object -First " + (MaxItems + 1));
                    ps.AddArgument(script);
                }, left, $"Stopped after {Budget.TotalSeconds:0} s.");
                var items = output.Where(o => o is not null).Select(Entry).Where(e => e is not null).Take(MaxItems).ToList();
                results.Add(new { items, error = (string?)null });
            }
            catch (Exception ex)
            {
                while (ex is AggregateException or System.Reflection.TargetInvocationException && ex.InnerException is not null) ex = ex.InnerException!;
                results.Add(new { items = Array.Empty<object>(), error = ex.Message });
            }
        }
        return results;
    }

    /// <summary>
    /// One entry from a scriptblock's output: a path (string, FileSystemInfo, PathInfo), or an object with Path
    /// (else FullName, else PSPath) and optional Name (or Title) and Icon. Provider paths are turned into plain ones.
    /// </summary>
    private static object? Entry(PSObject o)
    {
        var b = o.BaseObject;
        string? path = null, name = null, icon = null;
        switch (b)
        {
            case string str: path = str; break;
            case FileSystemInfo fi: path = fi.FullName; name = fi.Name; break;
            case PathInfo pi: path = pi.ProviderPath; break;
            default:
                path = Prop(o, "Path") ?? Prop(o, "FullName") ?? Prop(o, "PSPath");
                name = Prop(o, "Name") ?? Prop(o, "Title");
                icon = Prop(o, "Icon");
                break;
        }
        if (string.IsNullOrWhiteSpace(path)) return null;
        path = Paths.Plain(path.Trim());
        return new { path, name = string.IsNullOrWhiteSpace(name) ? null : name.Trim(), icon = string.IsNullOrWhiteSpace(icon) ? null : icon.Trim() };
    }

    private static string? Prop(PSObject o, string name) =>
        o.Properties[name]?.Value is { } v ? ((v is PSObject p ? p.BaseObject : v) is IEnumerable and not string ? null : v.ToString()) : null;
}
