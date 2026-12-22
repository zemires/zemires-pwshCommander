// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Management.Automation;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32;

namespace PwshCommander.Bridge;

// Cloud drives (#29, plugin API 1.6): Get-PcCloudRoot, Get-PcCloudState and Set-PcCloudState. The CloudDrives
// plugin (resources/plugins/CloudDrives) puts the folders in the drive menu, adds the Cloud column and the
// "Always keep on this device" / "Free up space" commands. Design: docs/design/specs/2026-12-19-cloud-drives-design.md.

/// <summary>A cloud provider's folder: OneDrive, Dropbox, Google Drive… <c>OnDemand</c>: a Cloud Files sync root,
/// whose files can be kept on the device or freed (Set-PcCloudState).</summary>
public sealed class PcCloudRoot
{
    public string Name { get; init; } = "";
    public string Provider { get; init; } = "";
    public string Path { get; init; } = "";
    public bool OnDemand { get; init; }
}

/// <summary>Where a file of a cloud folder is: not in one (None), only in the cloud, on the device, always kept.</summary>
public enum PcCloudFileState { None, OnlineOnly, Available, AlwaysKeep }

/// <summary>A file's or folder's cloud state (Get-PcCloudState).</summary>
public sealed class PcCloudState
{
    public string Path { get; init; } = "";
    public PcCloudFileState State { get; init; }
    public bool Pinned { get; init; }
    public bool Unpinned { get; init; }
    public PcCloudRoot? Root { get; init; }
}

/// <summary>Cloud folders and the cloud attributes of their files. Thread-safe; roots are cached per process.</summary>
public static class CloudFiles
{
    public const int Offline = 0x1000;
    public const int RecallOnOpen = 0x40000;
    public const int Pinned = 0x80000;
    public const int Unpinned = 0x100000;
    public const int RecallOnDataAccess = 0x400000;

    /// <summary>Extra on-demand roots, "Provider|Name|Path" separated by ';' (other Cloud Files providers, tests).</summary>
    public const string RootsVariable = "PWSHCMD_CLOUD_ROOTS";

    private static readonly TimeSpan CacheFor = TimeSpan.FromSeconds(30);
    private static readonly object Lock = new();
    private static PcCloudRoot[]? _roots;
    private static string? _rootsKey;
    private static readonly Stopwatch Age = new();

    private const string SyncRootManager = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager";

    /// <summary>The cloud folders of the current user that exist, each path once (cached for 30 s).</summary>
    public static PcCloudRoot[] Roots()
    {
        var key = Environment.GetEnvironmentVariable(RootsVariable) ?? "";
        lock (Lock)
        {
            if (_roots is not null && _rootsKey == key && Age.Elapsed < CacheFor) return _roots;
        }
        var roots = Find(key);
        lock (Lock)
        {
            _roots = roots;
            _rootsKey = key;
            Age.Restart();
        }
        return roots;
    }

    /// <summary>Forgets the cached roots (a client was installed or signed in).</summary>
    public static void Refresh()
    {
        lock (Lock) _roots = null;
    }

    private static PcCloudRoot[] Find(string extra)
    {
        var list = new List<PcCloudRoot>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void Add(string provider, string? name, string? path, bool onDemand)
        {
            if (string.IsNullOrWhiteSpace(path)) return;
            string full;
            try
            {
                if (!System.IO.Path.IsPathFullyQualified(path.Trim())) return;
                full = Trim(path);
                if (!Directory.Exists(full)) return;
            }
            catch { return; }
            if (!seen.Add(full)) return;
            list.Add(new PcCloudRoot
            {
                Provider = provider,
                Name = string.IsNullOrWhiteSpace(name) ? Leaf(full, provider) : name.Trim(),
                Path = full,
                OnDemand = onDemand,
            });
        }

        foreach (var (provider, name, path) in SyncRoots()) Add(provider, name, path, true);
        foreach (var (name, path) in Hotlist.OneDrive()) Add("OneDrive", name, path, true);
        // Dropbox: on demand only when its folder is a sync root too (then it is already listed).
        foreach (var (name, path) in Dropbox()) Add("Dropbox", name, path, false);
        foreach (var (name, path) in GoogleDrive()) Add("GoogleDrive", name, path, false);
        foreach (var part in extra.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var f = part.Split('|');
            if (f.Length == 3) Add(f[0].Trim(), f[1], f[2], true);
        }
        return list.ToArray();
    }

    /// <summary>The Cloud Files sync roots registered for the current user: (provider, display name, folder).</summary>
    private static IEnumerable<(string Provider, string Name, string Path)> SyncRoots()
    {
        var found = new List<(string, string, string)>();
        try
        {
            var sid = WindowsIdentity.GetCurrent().User?.Value;
            if (sid is null) return found;
            using var manager = Registry.LocalMachine.OpenSubKey(SyncRootManager);
            if (manager is null) return found;
            foreach (var id in manager.GetSubKeyNames())
            {
                // <Provider>!<SID>!<Account>: another user's roots are left out.
                var parts = id.Split('!');
                if (parts.Length >= 2 && !parts[1].Equals(sid, StringComparison.OrdinalIgnoreCase)) continue;
                using var root = manager.OpenSubKey(id);
                using var users = root?.OpenSubKey("UserSyncRoots");
                if (users?.GetValue(sid) is not string path || path.Length == 0) continue;
                var name = Indirect(root!.GetValue("DisplayNameResource") as string);
                found.Add((ProviderOf(parts[0]), name ?? "", path));
            }
        }
        catch { /* no access, or no Cloud Files on this Windows */ }
        return found;
    }

    /// <summary>A sync root id's provider part as a short name (OneDrive, Dropbox, GoogleDrive, iCloud, Box).</summary>
    internal static string ProviderOf(string id)
    {
        foreach (var known in new[] { "OneDrive", "Dropbox", "iCloud", "Box" })
            if (id.StartsWith(known, StringComparison.OrdinalIgnoreCase)) return known;
        if (id.Contains("Google", StringComparison.OrdinalIgnoreCase) || id.StartsWith("DriveFS", StringComparison.OrdinalIgnoreCase)) return "GoogleDrive";
        return id;
    }

    /// <summary>Dropbox's folders from its info.json (personal, business).</summary>
    private static IEnumerable<(string Name, string Path)> Dropbox()
    {
        var found = new List<(string, string)>();
        foreach (var folder in new[] { Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolder.ApplicationData })
        {
            try
            {
                var file = System.IO.Path.Combine(Environment.GetFolderPath(folder), "Dropbox", "info.json");
                if (!File.Exists(file)) continue;
                using var doc = JsonDocument.Parse(File.ReadAllText(file));
                foreach (var account in doc.RootElement.EnumerateObject())
                {
                    if (account.Value.ValueKind == JsonValueKind.Object && account.Value.TryGetProperty("path", out var p) && p.GetString() is { Length: > 0 } path)
                        found.Add((Leaf(path, "Dropbox"), path));
                }
            }
            catch { /* a file being written, or another format */ }
        }
        return found;
    }

    /// <summary>
    /// Google Drive for desktop: its streaming volume (fixed, ready, labelled "Google Drive"), at its "My Drive" when
    /// there is one, and the mirror folder %USERPROFILE%\My Drive.
    /// </summary>
    private static IEnumerable<(string Name, string Path)> GoogleDrive()
    {
        var found = new List<(string, string)>();
        DriveInfo[] drives;
        try { drives = DriveInfo.GetDrives(); }
        catch { drives = []; }
        foreach (var d in drives)
        {
            try
            {
                // Network drives are left out: VolumeLabel can wait on a server that is gone.
                if (d.DriveType != DriveType.Fixed || !d.IsReady || !d.VolumeLabel.Equals("Google Drive", StringComparison.OrdinalIgnoreCase)) continue;
                var mine = System.IO.Path.Combine(d.RootDirectory.FullName, "My Drive");
                found.Add(("Google Drive", Directory.Exists(mine) ? mine : d.RootDirectory.FullName));
            }
            catch { }
        }
        var mirror = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "My Drive");
        found.Add(("Google Drive", mirror));
        return found;
    }

    /// <summary>The state a file's attributes say: pinned wins, then unpinned or any "not on the device" attribute.</summary>
    public static PcCloudFileState StateOf(int attributes)
    {
        if ((attributes & Pinned) != 0) return PcCloudFileState.AlwaysKeep;
        if ((attributes & (Unpinned | RecallOnDataAccess | RecallOnOpen | Offline)) != 0) return PcCloudFileState.OnlineOnly;
        return PcCloudFileState.Available;
    }

    /// <summary>
    /// Whether reading a file with these attributes would download it (#268): any "not on the device" attribute, also
    /// on a pinned file the provider has not fetched yet (<see cref="StateOf"/> says AlwaysKeep), or unpinned (freeing
    /// it up was asked). What reads content for a listing (columns, icons) leaves such files alone.
    /// </summary>
    public static bool NeedsDownload(int attributes) =>
        (attributes & (RecallOnDataAccess | RecallOnOpen | Offline)) != 0 || (attributes & (Pinned | Unpinned)) == Unpinned;

    /// <summary>Whether <paramref name="path"/> is a file whose content is not on the device (false for a folder or a missing file).</summary>
    internal static bool IsOnlineOnlyFile(string path)
    {
        try
        {
            var a = File.GetAttributes(path);
            return (a & FileAttributes.Directory) == 0 && NeedsDownload((int)a);
        }
        catch { return false; }
    }

    /// <summary>
    /// Whether an item is a junction or symbolic link, which a walk does not enter. The reparse attribute alone does
    /// not say so: every folder of a cloud root (OneDrive…) has it too, but no link target. One whose target cannot
    /// be read counts as a link.
    /// </summary>
    internal static bool IsLink(FileSystemInfo item)
    {
        if ((item.Attributes & FileAttributes.ReparsePoint) == 0) return false;
        try { return item.LinkTarget is not null; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return true; }
    }

    /// <summary>Whether a FileSystemEnumerable enters a folder: any but a link (its ShouldRecursePredicate).</summary>
    internal static bool MayEnter(ref System.IO.Enumeration.FileSystemEntry e) =>
        (e.Attributes & FileAttributes.ReparsePoint) == 0 || !IsLink(e.ToFileSystemInfo());

    /// <summary>The on-demand root a full path is in (the deepest), or null.</summary>
    public static PcCloudRoot? RootOf(string path)
    {
        PcCloudRoot? best = null;
        foreach (var r in Roots())
        {
            if (!r.OnDemand || !Inside(path, r.Path)) continue;
            if (best is null || r.Path.Length > best.Path.Length) best = r;
        }
        return best;
    }

    /// <summary>"cloud" for a drive whose root is a cloud folder (the drive menu's icon), else null.</summary>
    public static string? DriveIcon(string? root)
    {
        if (string.IsNullOrEmpty(root)) return null;
        try
        {
            var t = Trim(root);
            return Roots().Any(r => r.Path.Equals(t, StringComparison.OrdinalIgnoreCase)) ? "cloud" : null;
        }
        catch { return null; }
    }

    /// <summary>A file's or folder's state; State None outside an on-demand root.</summary>
    public static PcCloudState Describe(FileSystemInfo item)
    {
        var path = item.FullName;
        var attrs = (int)item.Attributes;
        var root = RootOf(path);
        return new PcCloudState
        {
            Path = path,
            Root = root,
            Pinned = (attrs & Pinned) != 0,
            Unpinned = (attrs & Unpinned) != 0,
            State = root is null ? PcCloudFileState.None : StateOf(attrs),
        };
    }

    /// <summary>The attributes after a Set-PcCloudState of <paramref name="state"/> (only the pin bits change).</summary>
    public static int WithState(int attributes, PcCloudFileState state) => state switch
    {
        PcCloudFileState.AlwaysKeep => (attributes | Pinned) & ~Unpinned,
        PcCloudFileState.OnlineOnly => (attributes & ~Pinned) | Unpinned,
        _ => attributes & ~(Pinned | Unpinned),
    };

    /// <summary>Whether <paramref name="path"/> is <paramref name="root"/> or inside it.</summary>
    internal static bool Inside(string path, string root)
    {
        var r = root.TrimEnd('\\');
        return path.Equals(r, StringComparison.OrdinalIgnoreCase) || path.Equals(root, StringComparison.OrdinalIgnoreCase)
            || path.StartsWith(r + "\\", StringComparison.OrdinalIgnoreCase);
    }

    private static string Trim(string path)
    {
        var t = System.IO.Path.GetFullPath(path.Trim()).TrimEnd('\\', '/');
        return t.Length == 0 || t.EndsWith(':') ? t + "\\" : t;
    }

    private static string Leaf(string path, string fallback)
    {
        var leaf = System.IO.Path.GetFileName(path.TrimEnd('\\', '/'));
        return string.IsNullOrEmpty(leaf) ? fallback : leaf;
    }

    /// <summary>A display name: "@dll,-id" resources resolved, else the text as it is; null for nothing.</summary>
    private static string? Indirect(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (!value.StartsWith('@')) return value;
        var buffer = new StringBuilder(512);
        return SHLoadIndirectString(value, buffer, buffer.Capacity, IntPtr.Zero) == 0 ? buffer.ToString() : null;
    }

    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
    private static extern int SHLoadIndirectString(string source, StringBuilder output, int size, IntPtr reserved);
}

/// <summary>
/// The cloud folders of the current user: OneDrive (every account and synced library), Dropbox, Google Drive for
/// desktop, and the other Cloud Files providers (iCloud, Box…). <c>OnDemand</c> folders support Set-PcCloudState.
/// <example>Get-PcCloudRoot | Format-Table Name, Provider, Path, OnDemand</example>
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcCloudRoot")]
[OutputType(typeof(PcCloudRoot))]
public sealed class GetPcCloudRootCommand : PSCmdlet
{
    /// <summary>Reads the folders again instead of the copy kept for 30 seconds.</summary>
    [Parameter]
    public SwitchParameter Refresh { get; set; }

    protected override void EndProcessing()
    {
        if (Refresh) CloudFiles.Refresh();
        foreach (var r in CloudFiles.Roots()) WriteObject(r);
    }
}

/// <summary>
/// Whether files of a cloud folder are only in the cloud (OnlineOnly), on this device (Available) or always kept
/// on it (AlwaysKeep), from their attributes; None outside an on-demand cloud folder.
/// <example>Get-ChildItem | Get-PcCloudState | Where-Object State -eq OnlineOnly</example>
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcCloudState", DefaultParameterSetName = "LiteralPath")]
[OutputType(typeof(PcCloudState))]
public sealed class GetPcCloudStateCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipelineByPropertyName = true, ParameterSetName = "LiteralPath")]
    [Alias("PSPath", "FullName", "LP", "Path")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, ValueFromPipeline = true, ParameterSetName = "InputObject")]
    public FileSystemInfo[] InputObject { get; set; } = [];

    protected override void ProcessRecord()
    {
        if (ParameterSetName == "InputObject")
        {
            foreach (var i in InputObject) WriteObject(CloudFiles.Describe(i));
            return;
        }
        foreach (var p in LiteralPath)
        {
            string full;
            try { full = GetUnresolvedProviderPathFromPSPath(p); }
            catch (Exception ex) { WriteError(new ErrorRecord(ex, "PcCloudStatePath", ErrorCategory.InvalidArgument, p)); continue; }
            FileSystemInfo item = Directory.Exists(full) ? new DirectoryInfo(full) : new FileInfo(full);
            if (!item.Exists)
            {
                WriteError(new ErrorRecord(new ItemNotFoundException("Cannot find path '" + full + "' because it does not exist."), "PathNotFound", ErrorCategory.ObjectNotFound, p));
                continue;
            }
            WriteObject(CloudFiles.Describe(item));
        }
    }
}

/// <summary>
/// Keeps files of a cloud folder on this device (AlwaysKeep: attrib +P -U), frees their space (OnlineOnly:
/// -P +U) or lets the provider decide again (Available: -P -U), as Explorer's commands do: a folder and everything
/// in it. The provider then downloads or frees the files in the background. Only inside an on-demand cloud folder
/// (Get-PcCloudRoot).
/// <example>Set-PcCloudState -LiteralPath .\Photos -State OnlineOnly</example>
/// </summary>
[Cmdlet(VerbsCommon.Set, "PcCloudState", SupportsShouldProcess = true)]
public sealed class SetPcCloudStateCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName", "LP", "Path")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    [ValidateSet("AlwaysKeep", "OnlineOnly", "Available", IgnoreCase = true)]
    public string State { get; set; } = "";

    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private long _last = -1000;
    private int _done;

    private PcCloudFileState Target => Enum.Parse<PcCloudFileState>(State, ignoreCase: true);

    private string What => Target switch
    {
        PcCloudFileState.AlwaysKeep => "Always keep on this device",
        PcCloudFileState.OnlineOnly => "Free up space",
        _ => "Stop always keeping",
    };

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            if (Stopping) return;
            string full;
            try { full = GetUnresolvedProviderPathFromPSPath(p); }
            catch (Exception ex) { WriteError(new ErrorRecord(ex, "PcCloudStatePath", ErrorCategory.InvalidArgument, p)); continue; }
            FileSystemInfo item = Directory.Exists(full) ? new DirectoryInfo(full) : new FileInfo(full);
            if (!item.Exists)
            {
                WriteError(new ErrorRecord(new ItemNotFoundException("Cannot find path '" + full + "' because it does not exist."), "PathNotFound", ErrorCategory.ObjectNotFound, p));
                continue;
            }
            if (CloudFiles.RootOf(full) is null)
            {
                WriteError(new ErrorRecord(new InvalidOperationException($"'{full}' is not in a cloud folder that keeps files online only (Get-PcCloudRoot lists them)."),
                    "NotInCloudFolder", ErrorCategory.InvalidOperation, full));
                continue;
            }
            if (!ShouldProcess(full, What)) continue;
            Apply(item);
            if (item is DirectoryInfo dir) Walk(dir);
        }
    }

    protected override void EndProcessing() =>
        WriteProgress(new ProgressRecord(1, What, "Done") { RecordType = ProgressRecordType.Completed });

    /// <summary>Everything in a folder, depth first; junctions and symbolic links are not followed (cloud
    /// placeholders are reparse points too, but without a link target).</summary>
    private void Walk(DirectoryInfo dir)
    {
        IEnumerable<FileSystemInfo> children;
        try { children = dir.EnumerateFileSystemInfos("*", new EnumerationOptions { IgnoreInaccessible = false, RecurseSubdirectories = false, AttributesToSkip = 0 }).ToList(); }
        catch (Exception ex) { WriteError(new ErrorRecord(ex, "PcCloudStateList", ErrorCategory.ReadError, dir.FullName)); return; }
        foreach (var c in children)
        {
            if (Stopping) return;
            if (CloudFiles.IsLink(c)) continue;
            Apply(c);
            if (c is DirectoryInfo d) Walk(d);
        }
    }

    private void Apply(FileSystemInfo item)
    {
        try
        {
            var before = (int)item.Attributes;
            var after = CloudFiles.WithState(before, Target);
            if (after != before) File.SetAttributes(item.FullName, (FileAttributes)Settable(after));
        }
        catch (Exception ex)
        {
            var category = ex is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ErrorCategory.WriteError;
            WriteError(new ErrorRecord(ex, "PcCloudStateSet", category, item.FullName));
        }
        _done++;
        var now = _clock.ElapsedMilliseconds;
        if (now - _last < 200) return;
        _last = now;
        WriteProgress(new ProgressRecord(1, What, $"{_done} items · {item.Name}"));
    }

    /// <summary>
    /// The attributes SetFileAttributes takes: read-only, hidden, system, archive, temporary, offline, not content
    /// indexed, no scrub data, pinned, unpinned (as attrib passes them); Normal when none is left.
    /// </summary>
    private static int Settable(int attributes)
    {
        const int mask = 0x1 | 0x2 | 0x4 | 0x20 | 0x100 | 0x1000 | 0x2000 | 0x20000 | CloudFiles.Pinned | CloudFiles.Unpinned;
        var v = attributes & mask;
        return v == 0 ? 0x80 : v;
    }
}
