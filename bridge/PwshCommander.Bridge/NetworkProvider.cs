// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Provider;
using System.Runtime.InteropServices;

namespace PwshCommander.Bridge;

/// <summary>A computer, device or share of the Network drive.</summary>
public sealed class NetworkItem
{
    public string Name { get; init; } = "";
    /// <summary>Computer, Share, Printer, or the shell's type for other devices (Media Device, ...).</summary>
    public string Type { get; init; } = "";
    /// <summary><c>\\server</c> or <c>\\server\share</c>; the shell's parsing path for other devices.</summary>
    public string Path { get; init; } = "";
    public string Remark { get; init; } = "";
    public override string ToString() => Path;
}

/// <summary>
/// The network as in Explorer: <c>Network:\</c> lists the computers and devices the shell finds,
/// <c>Network:\server</c> that server's shares, and below that (<c>Network:\server\share\...</c>) the
/// folders and files of <c>\\server\share\...</c>, as FileInfo/DirectoryInfo. The drive's root is empty,
/// so provider paths are <c>server\share\...</c>; <see cref="ToUnc"/> turns them into UNC paths.
/// Registered by importing the bridge module (init.ps1) and in the Lister's runspace pool.
/// </summary>
[CmdletProvider(ProviderName, ProviderCapabilities.None)]
public sealed class NetworkProvider : NavigationCmdletProvider
{
    public const string ProviderName = "Network";

    private static readonly TimeSpan CacheFor = TimeSpan.FromSeconds(30);
    private static (DateTime at, NetworkItem[] items)? _computers;
    private static readonly object ComputersLock = new();
    private static readonly ConcurrentDictionary<string, (DateTime at, NetworkItem[]? shares)> Shares = new(StringComparer.OrdinalIgnoreCase);

    protected override Collection<PSDriveInfo> InitializeDefaultDrives()
    {
        // Discovery takes seconds: start it now, so the first look at Network:\ finds it done or under way.
        Refresh();
        return new() { new PSDriveInfo(ProviderName, ProviderInfo, "", "Computers and shares on the network", null) };
    }

    /// <summary><c>\\server\share\...</c> for a provider path at a share or below it, else null.</summary>
    public static string? ToUnc(string? path)
    {
        var parts = Split(path);
        return parts.Length >= 2 ? @"\\" + string.Join('\\', parts) : null;
    }

    private static string[] Split(string? path)
    {
        if (string.IsNullOrEmpty(path)) return Array.Empty<string>();
        var p = path.Replace('/', '\\');
        // A provider-qualified path or one with the drive still on it.
        var q = p.IndexOf("::", StringComparison.Ordinal);
        if (q >= 0) p = p[(q + 2)..];
        if (p.StartsWith(ProviderName + ":", StringComparison.OrdinalIgnoreCase)) p = p[(ProviderName.Length + 1)..];
        return p.Split('\\', StringSplitOptions.RemoveEmptyEntries);
    }

    private static string Join(IEnumerable<string> parts) => string.Join('\\', parts);

    protected override bool IsValidPath(string path) => true;

    protected override bool ItemExists(string path)
    {
        var parts = Split(path);
        switch (parts.Length)
        {
            case 0: return true;
            case 1: return FindComputer(parts[0]) is not null || GetShares(parts[0]) is not null;
            case 2 when Directory.Exists(ToUnc(path)): return true;
            case 2: return GetShares(parts[0])?.Any(s => s.Name.Equals(parts[1], StringComparison.OrdinalIgnoreCase)) == true;
            default:
                var unc = ToUnc(path)!;
                return Directory.Exists(unc) || File.Exists(unc);
        }
    }

    protected override bool IsItemContainer(string path)
    {
        var parts = Split(path);
        return parts.Length switch
        {
            0 => true,
            // A device the shell found that is not a computer has no shares.
            1 => FindComputer(parts[0]) is not { } c || c.Type == "Computer",
            _ => Directory.Exists(ToUnc(path)),
        };
    }

    protected override bool HasChildItems(string path)
    {
        var parts = Split(path);
        if (parts.Length < 2) return IsItemContainer(path);
        try { return Directory.EnumerateFileSystemEntries(ToUnc(path)!).Any(); }
        catch { return false; }
    }

    protected override void GetItem(string path)
    {
        var parts = Split(path);
        switch (parts.Length)
        {
            case 0:
                WriteItemObject(Display(new NetworkItem { Name = "Network", Type = "Network" }), "", true);
                break;
            case 1:
                var c = FindComputer(parts[0]) ?? new NetworkItem { Name = parts[0], Type = "Computer", Path = @"\\" + parts[0] };
                WriteItemObject(Display(c), parts[0], c.Type == "Computer");
                break;
            default:
                var unc = ToUnc(path)!;
                if (Directory.Exists(unc)) WriteItemObject(new DirectoryInfo(unc), Join(parts), true);
                else if (File.Exists(unc)) WriteItemObject(new FileInfo(unc), Join(parts), false);
                else WriteError(NotFound(path));
                break;
        }
    }

    protected override void GetChildItems(string path, bool recurse) => Children(Split(path), recurse, nameOnly: false);

    protected override void GetChildNames(string path, ReturnContainers returnContainers) => Children(Split(path), false, nameOnly: true);

    private void Children(string[] parts, bool recurse, bool nameOnly)
    {
        if (Stopping) return;
        if (parts.Length == 0)
        {
            foreach (var c in GetComputers())
            {
                var container = c.Type == "Computer";
                Write(c, c.Name, container, nameOnly);
                if (recurse && container) Children(new[] { c.Name }, true, nameOnly);
            }
            return;
        }
        if (parts.Length == 1)
        {
            var shares = GetShares(parts[0]);
            if (shares is null)
            {
                WriteError(new ErrorRecord(new IOException($"Cannot list the shares of '{parts[0]}'."), "NetworkShares", ErrorCategory.ReadError, parts[0]));
                return;
            }
            foreach (var s in shares)
            {
                var container = s.Type == "Share";
                Write(s, parts[0] + "\\" + s.Name, container, nameOnly);
                if (recurse && container) Children(new[] { parts[0], s.Name }, true, nameOnly);
            }
            return;
        }
        var unc = ToUnc(Join(parts))!;
        IEnumerable<FileSystemInfo> items;
        try { items = new DirectoryInfo(unc).EnumerateFileSystemInfos(); }
        catch (Exception ex)
        {
            WriteError(new ErrorRecord(ex, "NetworkList", ErrorCategory.ReadError, unc));
            return;
        }
        foreach (var fsi in items)
        {
            if (Stopping) return;
            // Like the FileSystem provider: hidden and system items only with -Force.
            if (!Force && (fsi.Attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0) continue;
            var isDir = fsi is DirectoryInfo;
            var child = Join(parts) + "\\" + fsi.Name;
            Write(fsi, child, isDir, nameOnly);
            if (recurse && isDir && !CloudFiles.IsLink(fsi))
                Children(Split(child), true, nameOnly);
        }
    }

    private void Write(object item, string path, bool container, bool nameOnly)
    {
        if (nameOnly) WriteItemObject(path[(path.LastIndexOf('\\') + 1)..], path, container);
        else WriteItemObject(item is NetworkItem n ? Display(n) : item, path, container);
    }

    private static readonly PSMemberSet DisplaySet = new("PSStandardMembers", new PSMemberInfo[]
    {
        new PSPropertySet("DefaultDisplayPropertySet", new[] { "Name", "Type", "Path", "Remark" }),
    });

    /// <summary>Formats as Name/Type/Path/Remark instead of the provider's PS* notes.</summary>
    private static PSObject Display(NetworkItem n)
    {
        var o = new PSObject(n);
        o.Members.Add(DisplaySet.Copy());
        return o;
    }

    private static ErrorRecord NotFound(string path) =>
        new(new ItemNotFoundException($"Cannot find path '{path}' because it does not exist."), "PathNotFound", ErrorCategory.ObjectNotFound, path);

    // ---- Computers: the shell's Network folder, as in Explorer ----

    private static NetworkItem? FindComputer(string name) =>
        GetComputers().FirstOrDefault(c => c.Name.Equals(name, StringComparison.OrdinalIgnoreCase));

    /// <summary>
    /// The computers and devices found. The shell's scan blocks 15–30 s, so like Explorer this answers from
    /// the last result (kept in memory, and on disk across sessions: <see cref="CacheFile"/>) and, when that is
    /// older than <see cref="CacheFor"/>, scans again in the background; a scan that finds something new
    /// sends <c>{t:'network'}</c> and the panels on Network:\ reload. Only with no result at all does it wait.
    /// </summary>
    internal static NetworkItem[] GetComputers()
    {
        Task<NetworkItem[]> task;
        lock (ComputersLock)
        {
            _computers ??= LoadCache() is { } saved ? (DateTime.MinValue, saved) : null;
            if (_computers is { } c)
            {
                if (DateTime.UtcNow - c.at >= CacheFor) Refresh();
                return WithWsl(c.items);
            }
            task = Refresh();
        }
        return WithWsl(task.Wait(TimeSpan.FromSeconds(60)) ? task.Result : Array.Empty<NetworkItem>());
    }

    private static string CacheFile =>
        System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "pwshCommander", "network.json");

    private static NetworkItem[]? LoadCache()
    {
        try { return System.Text.Json.JsonSerializer.Deserialize<NetworkItem[]>(File.ReadAllText(CacheFile)); }
        catch { return null; }
    }

    private static void SaveCache(NetworkItem[] items)
    {
        try
        {
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(CacheFile)!);
            File.WriteAllText(CacheFile, System.Text.Json.JsonSerializer.Serialize(items));
        }
        catch { /* best effort */ }
    }

    private static bool Same(NetworkItem[] a, NetworkItem[] b) =>
        a.Length == b.Length && a.Zip(b).All(p => p.First.Name == p.Second.Name && p.First.Type == p.Second.Type && p.First.Path == p.Second.Path);

    // ---- WSL: \\wsl.localhost, its distributions as shares ----

    public const string WslHost = "wsl.localhost";

    private static bool IsWsl(string server) =>
        server.Equals(WslHost, StringComparison.OrdinalIgnoreCase) || server.Equals("wsl$", StringComparison.OrdinalIgnoreCase);

    /// <summary>The computers plus <c>\\wsl.localhost</c> when WSL has a distribution installed.</summary>
    private static NetworkItem[] WithWsl(NetworkItem[] items)
    {
        if (WslDistributions().Length == 0 || items.Any(i => IsWsl(i.Name))) return items;
        var wsl = new NetworkItem { Name = WslHost, Type = "Computer", Path = @"\\" + WslHost, Remark = "Windows Subsystem for Linux" };
        var at = Array.FindIndex(items, i => i.Type != "Computer");
        var list = items.ToList();
        list.Insert(at < 0 ? list.Count : at, wsl);
        return list.ToArray();
    }

    /// <summary>The user's WSL distributions (HKCU\...\Lxss), which <c>\\wsl.localhost</c> serves as shares; NetShareEnum knows none.</summary>
    internal static string[] WslDistributions()
    {
        try
        {
            using var lxss = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Lxss");
            if (lxss is null) return Array.Empty<string>();
            var names = new List<string>();
            foreach (var id in lxss.GetSubKeyNames())
            {
                using var k = lxss.OpenSubKey(id);
                if (k?.GetValue("DistributionName") is string n && n.Length > 0) names.Add(n);
            }
            names.Sort(StringComparer.OrdinalIgnoreCase);
            return names.ToArray();
        }
        catch { return Array.Empty<string>(); }
    }

    private static Task<NetworkItem[]>? _discovery;

    private static Task<NetworkItem[]> Refresh()
    {
        lock (ComputersLock)
        {
            if (_discovery is { IsCompleted: false } running) return running;
            return _discovery = Task.Run(() =>
            {
                var items = EnumerateNetworkFolder();
                NetworkItem[]? before;
                lock (ComputersLock)
                {
                    before = _computers?.items;
                    // A scan that failed or hung keeps the last result.
                    if (items is null) { _computers = (DateTime.UtcNow, before ?? Array.Empty<NetworkItem>()); return _computers.Value.items; }
                    _computers = (DateTime.UtcNow, items);
                }
                if (before is null || !Same(before, items))
                {
                    SaveCache(items);
                    Engine.Send(new { t = "network" });
                }
                return items;
            });
        }
    }

    /// <summary>
    /// Shell.Application's Network folder (FOLDERID_NetworkFolder): computers, media devices, printers...
    /// Run on its own STA thread (the shell's objects want one). Enumerating blocks while the shell discovers
    /// (15–30 s); null when it fails or takes over two minutes.
    /// </summary>
    private static NetworkItem[]? EnumerateNetworkFolder()
    {
        NetworkItem[]? result = null;
        var t = new Thread(() =>
        {
            try
            {
                var type = Type.GetTypeFromProgID("Shell.Application");
                if (type is null) return;
                dynamic shell = Activator.CreateInstance(type)!;
                dynamic? folder = shell.NameSpace("shell:::{F02C1A0D-BE21-4350-88B0-7367FC96EF3C}");
                if (folder is null) return;
                var list = new List<NetworkItem>();
                foreach (dynamic item in folder.Items())
                {
                    string name = item.Name ?? "", type2 = item.Type ?? "", path = item.Path ?? "";
                    // Computers: \\NAME. Their child name is the host name, so Network:\NAME works.
                    if (path.StartsWith(@"\\", StringComparison.Ordinal) && path.IndexOf('\\', 2) < 0)
                        list.Add(new NetworkItem { Name = path[2..], Type = "Computer", Path = path, Remark = name != path[2..] ? name : "" });
                    else if (name.Length > 0 && name.IndexOfAny(new[] { '\\', '/', ':', '*', '?' }) < 0)
                        list.Add(new NetworkItem { Name = name, Type = type2.Length > 0 ? type2 : "Device", Path = path });
                }
                result = list
                    .GroupBy(i => i.Name, StringComparer.OrdinalIgnoreCase).Select(g => g.First())
                    .OrderBy(i => i.Type == "Computer" ? 0 : 1).ThenBy(i => i.Name, StringComparer.OrdinalIgnoreCase)
                    .ToArray();
            }
            catch { /* no shell or no network discovery: an empty list */ }
        }) { IsBackground = true, Name = "pwshCommander network" };
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        return t.Join(TimeSpan.FromMinutes(2)) ? result : null;
    }

    // ---- Shares: NetShareEnum ----

    /// <summary>The visible shares of a server (no <c>$</c> shares, like Explorer), or null if it cannot be reached.</summary>
    internal static NetworkItem[]? GetShares(string server)
    {
        if (IsWsl(server))
        {
            var distros = WslDistributions();
            return distros.Length == 0 ? null : distros
                .Select(d => new NetworkItem { Name = d, Type = "Share", Path = $@"\\{server}\{d}", Remark = "WSL distribution" })
                .ToArray();
        }
        if (Shares.TryGetValue(server, out var hit) && DateTime.UtcNow - hit.at < CacheFor) return hit.shares;
        var shares = EnumerateShares(server);
        Shares[server] = (DateTime.UtcNow, shares);
        return shares;
    }

    private static NetworkItem[]? EnumerateShares(string server)
    {
        var resume = 0;
        var rc = NetShareEnum(server, 1, out var buf, -1, out var read, out _, ref resume);
        try
        {
            if (rc != 0 && rc != ErrorMoreData) return null;
            var list = new List<NetworkItem>(read);
            var size = Marshal.SizeOf<ShareInfo1>();
            for (var i = 0; i < read; i++)
            {
                var si = Marshal.PtrToStructure<ShareInfo1>(buf + i * size);
                var kind = si.type & 0xFF;
                if ((si.type & StypeSpecial) != 0 || si.netname.EndsWith('$')) continue;
                var type = kind switch { 0 => "Share", 1 => "Printer", _ => null };
                if (type is null) continue;
                list.Add(new NetworkItem { Name = si.netname, Type = type, Path = $@"\\{server}\{si.netname}", Remark = si.remark ?? "" });
            }
            return list.OrderBy(s => s.Name, StringComparer.OrdinalIgnoreCase).ToArray();
        }
        finally { if (buf != IntPtr.Zero) NetApiBufferFree(buf); }
    }

    private const int ErrorMoreData = 234;
    private const uint StypeSpecial = 0x80000000;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ShareInfo1
    {
        public string netname;
        public uint type;
        public string? remark;
    }

    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int NetShareEnum(string server, int level, out IntPtr buf, int prefMaxLen, out int entriesRead, out int totalEntries, ref int resumeHandle);

    [DllImport("netapi32.dll")]
    private static extern int NetApiBufferFree(IntPtr buf);
}
