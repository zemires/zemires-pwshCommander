// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Management.Automation;
using System.Security.Cryptography;

namespace PwshCommander.Bridge;

// Directory compare and sync (#27, plugin API 1.5): Get-PcFileHash, Compare-PcFolder and Sync-PcFolder. The
// DirSync plugin (resources/plugins/DirSync) is the UI on top: a dialog, the result list and the sync dialog.

/// <summary>A file's hash, shaped like Get-FileHash's output (plus the length).</summary>
public sealed class PcFileHash
{
    public string Algorithm { get; init; } = "";
    public string Hash { get; init; } = "";
    public string Path { get; init; } = "";
    public long Length { get; init; }
}

/// <summary>Streamed hashing and content comparison, stoppable, with byte progress.</summary>
public static class PcHash
{
    private const int Buffer = 1 << 20;

    /// <summary>The hash of a file as upper-case hex; null when stopped.</summary>
    public static string? Compute(string path, string algorithm, Func<bool>? stopping = null, Action<long, long>? progress = null)
    {
        using IncrementalHash h = algorithm.ToUpperInvariant() switch
        {
            "SHA256" => IncrementalHash.CreateHash(HashAlgorithmName.SHA256),
            "SHA1" => IncrementalHash.CreateHash(HashAlgorithmName.SHA1),
            "SHA384" => IncrementalHash.CreateHash(HashAlgorithmName.SHA384),
            "SHA512" => IncrementalHash.CreateHash(HashAlgorithmName.SHA512),
            "MD5" => IncrementalHash.CreateHash(HashAlgorithmName.MD5),
            _ => throw new ArgumentException("Unknown algorithm: " + algorithm),
        };
        using var s = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1, FileOptions.SequentialScan);
        var buffer = new byte[Buffer];
        long done = 0;
        int n;
        while ((n = s.Read(buffer, 0, buffer.Length)) > 0)
        {
            if (stopping?.Invoke() == true) return null;
            h.AppendData(buffer, 0, n);
            done += n;
            progress?.Invoke(done, s.Length);
        }
        return Convert.ToHexString(h.GetHashAndReset());
    }

    /// <summary>Whether two files have the same bytes (stops at the first difference); null when stopped.</summary>
    public static bool? SameContent(string a, string b, Func<bool>? stopping = null, Action<long>? progress = null)
    {
        using var x = new FileStream(a, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1, FileOptions.SequentialScan);
        using var y = new FileStream(b, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1, FileOptions.SequentialScan);
        if (x.Length != y.Length) return false;
        var bx = new byte[Buffer];
        var by = new byte[Buffer];
        while (true)
        {
            if (stopping?.Invoke() == true) return null;
            var n = x.ReadAtLeast(bx, bx.Length, throwOnEndOfStream: false);
            var m = y.ReadAtLeast(by, n, throwOnEndOfStream: false);
            if (n != m) return false;
            if (n == 0) return true;
            if (!bx.AsSpan(0, n).SequenceEqual(by.AsSpan(0, n))) return false;
            progress?.Invoke(n);
        }
    }
}

/// <summary>
/// The hash of files, streamed (stoppable with Ctrl+C, progress on large files). Output like Get-FileHash:
/// Algorithm, Hash (upper-case hex), Path, plus Length.
/// <example>Get-PcFileHash *.iso -Algorithm SHA1</example>
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcFileHash", DefaultParameterSetName = "Path")]
[OutputType(typeof(PcFileHash))]
public sealed class GetPcFileHashCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ParameterSetName = "Path")]
    public string[] Path { get; set; } = [];

    [Parameter(Mandatory = true, ValueFromPipelineByPropertyName = true, ParameterSetName = "LiteralPath")]
    [Alias("PSPath", "FullName", "LP")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Position = 1)]
    [ValidateSet("SHA256", "SHA1", "SHA384", "SHA512", "MD5", IgnoreCase = true)]
    public string Algorithm { get; set; } = "SHA256";

    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private long _last = -1000;

    protected override void ProcessRecord()
    {
        foreach (var file in Files())
        {
            if (Stopping) return;
            try
            {
                if (Directory.Exists(file)) throw new IOException("Not a file: " + file);
                var leaf = System.IO.Path.GetFileName(file);
                var hash = PcHash.Compute(file, Algorithm, () => Stopping, (done, total) =>
                {
                    var now = _clock.ElapsedMilliseconds;
                    if (total < 64L << 20 || now - _last < 200) return;
                    _last = now;
                    WriteProgress(new ProgressRecord(1, "Hashing", leaf) { PercentComplete = (int)(100 * done / Math.Max(1, total)) });
                });
                if (hash is null) return;
                WriteObject(new PcFileHash { Algorithm = Algorithm.ToUpperInvariant(), Hash = hash, Path = file, Length = new FileInfo(file).Length });
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                var category = ex is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ErrorCategory.ReadError;
                WriteError(new ErrorRecord(ex, "PcFileHash", category, file));
            }
        }
        WriteProgress(new ProgressRecord(1, "Hashing", "Done") { RecordType = ProgressRecordType.Completed });
    }

    private IEnumerable<string> Files()
    {
        var literal = ParameterSetName == "LiteralPath";
        foreach (var p in literal ? LiteralPath : Path)
        {
            List<string> found = [];
            try
            {
                if (literal)
                {
                    found.Add(SessionState.Path.GetUnresolvedProviderPathFromPSPath(p, out var provider, out _));
                    if (provider.Name != "FileSystem") throw new ArgumentException("Get-PcFileHash works on files on disk: " + p);
                }
                else
                {
                    var paths = SessionState.Path.GetResolvedProviderPathFromPSPath(p, out var provider);
                    if (provider.Name != "FileSystem") throw new ArgumentException("Get-PcFileHash works on files on disk: " + p);
                    found.AddRange(paths);
                }
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex, "PcFileHashPath", ErrorCategory.ObjectNotFound, p));
            }
            foreach (var f in found) yield return f;
        }
    }
}

/// <summary>
/// One difference (or, with -IncludeEqual, one equal file) between two folders. <see cref="Action"/> is what
/// Sync-PcFolder does with it; Compare-PcFolder suggests one by its -Mode, and it can be changed.
/// </summary>
public sealed class CompareItem
{
    /// <summary>Statuses: the item exists on both sides, or on one.</summary>
    public static readonly string[] Statuses = ["Equal", "LeftOnly", "RightOnly", "LeftNewer", "RightNewer", "Differs", "Error"];

    /// <summary>Actions: copy left to right, right to left, leave it, delete on one side, nothing to do.</summary>
    public static readonly string[] Actions = ["ToRight", "ToLeft", "Skip", "DeleteLeft", "DeleteRight", "None"];

    /// <summary>The path below both folders, e.g. <c>sub\file.txt</c>.</summary>
    public string Path { get; init; } = "";
    public string Status { get; init; } = "";

    private string _action = "None";

    public string Action
    {
        get => _action;
        set
        {
            var a = Actions.FirstOrDefault(x => string.Equals(x, value, StringComparison.OrdinalIgnoreCase))
                ?? throw new ArgumentException($"Unknown action '{value}': use {string.Join(", ", Actions)}.");
            _action = a;
        }
    }

    /// <summary>The action Compare-PcFolder suggested.</summary>
    public string SuggestedAction { get; init; } = "None";

    /// <summary>A folder that exists on one side only (copied or deleted whole), or a file on one side and a folder on the other.</summary>
    public bool IsFolder { get; init; }

    public string LeftPath { get; init; } = "";
    public string RightPath { get; init; } = "";
    public bool LeftExists { get; init; }
    public bool RightExists { get; init; }
    public long? LeftLength { get; init; }
    public long? RightLength { get; init; }
    public DateTime? LeftTime { get; init; }
    public DateTime? RightTime { get; init; }

    /// <summary>Why the item has its status, where that is not obvious (an error, a file against a folder).</summary>
    public string Note { get; init; } = "";

    // For the list popup and the panels' item mapping: the item's name, its size and date, and a path to act on.
    public string Name => Path;
    public bool PSIsContainer => IsFolder;
    public long? Length => LeftExists ? LeftLength : RightLength;
    public DateTime? LastWriteTime => LeftExists ? LeftTime : RightTime;
    public string PSPath => LeftExists ? LeftPath : RightPath;

    /// <summary>Whether the action fits the item: a copy needs its source, a delete its target.</summary>
    public bool CanDo(string action) => action switch
    {
        "ToRight" or "DeleteLeft" => LeftExists,
        "ToLeft" or "DeleteRight" => RightExists,
        "Skip" => Status != "Equal",
        "None" => Status == "Equal",
        _ => false,
    };

    public override string ToString() => $"{Status} {Path}";

    /// <summary>An item from the pipeline: a CompareItem, or an object with its properties (a job's copy, JSON).</summary>
    internal static CompareItem From(PSObject o)
    {
        if (o.BaseObject is CompareItem c) return c;
        T? Get<T>(string name)
        {
            var v = o.Properties[name]?.Value;
            if (v is PSObject p) v = p.BaseObject;
            if (v is null) return default;
            return LanguagePrimitives.ConvertTo<T>(v);
        }
        return new CompareItem
        {
            Path = Get<string>("Path") ?? "",
            Status = Get<string>("Status") ?? "",
            Action = Get<string>("Action") ?? "None",
            SuggestedAction = Get<string>("SuggestedAction") ?? "None",
            IsFolder = Get<bool>("IsFolder"),
            LeftPath = Get<string>("LeftPath") ?? "",
            RightPath = Get<string>("RightPath") ?? "",
            LeftExists = Get<bool>("LeftExists"),
            RightExists = Get<bool>("RightExists"),
            LeftLength = Get<long?>("LeftLength"),
            RightLength = Get<long?>("RightLength"),
            LeftTime = Get<DateTime?>("LeftTime"),
            RightTime = Get<DateTime?>("RightTime"),
        };
    }
}

/// <summary>
/// Compares two folders by name, size and date (with a tolerance), optionally by content, and writes a
/// <see cref="CompareItem"/> per difference, with the action Sync-PcFolder would take by -Mode. Folders are
/// enumerated with .NET; junctions and folder links are not followed.
/// <example>Compare-PcFolder C:\src D:\backup\src -Mode ToRight -Mirror | Sync-PcFolder -Delete</example>
/// </summary>
[Cmdlet(VerbsData.Compare, "PcFolder")]
[OutputType(typeof(CompareItem))]
public sealed class ComparePcFolderCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public string Left { get; set; } = "";

    [Parameter(Mandatory = true, Position = 1)]
    public string Right { get; set; } = "";

    /// <summary>File name masks (* and ?; a mask without wildcards matches inside names, as in Find).</summary>
    [Parameter]
    public string[] Name { get; set; } = ["*"];

    /// <summary>Masks of file and folder names to leave out.</summary>
    [Parameter]
    public string[] Exclude { get; set; } = [];

    /// <summary>Folder levels to compare below the two folders: 0 = their files only; -1 (default) = all.</summary>
    [Parameter]
    public int Depth { get; set; } = -1;

    /// <summary>Compare the bytes of files of the same size (dates then only decide which side is newer).</summary>
    [Parameter]
    public SwitchParameter Content { get; set; }

    /// <summary>Seconds two times may differ and still count as equal (default 2: FAT, exFAT, many shares).</summary>
    [Parameter]
    [ValidateRange(0, 86400)]
    public double Tolerance { get; set; } = 2;

    /// <summary>Times exactly one hour apart (within the tolerance) count as equal: daylight saving on FAT drives.</summary>
    [Parameter]
    public SwitchParameter IgnoreHourShift { get; set; }

    /// <summary>The suggested actions: both ways, or one way from left to right / right to left.</summary>
    [Parameter]
    [ValidateSet("TwoWay", "ToRight", "ToLeft", IgnoreCase = true)]
    public string Mode { get; set; } = "TwoWay";

    /// <summary>One way only: make the target equal to the source (items only in the target are marked for deletion, newer targets overwritten).</summary>
    [Parameter]
    public SwitchParameter Mirror { get; set; }

    /// <summary>Also write the files that are equal (Status Equal, Action None).</summary>
    [Parameter]
    public SwitchParameter IncludeEqual { get; set; }

    private static readonly EnumerationOptions Children = new() { RecurseSubdirectories = false, IgnoreInaccessible = false, AttributesToSkip = 0 };

    private Func<string, bool> _name = _ => true;
    private Func<string, bool> _excluded = _ => false;
    private bool _allNames;
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private long _lastProgress = -1000;
    private int _files;

    protected override void EndProcessing()
    {
        var left = Folder(Left);
        var right = Folder(Right);
        if (left is null || right is null) return;
        if (Same(left, right) || Inside(left, right) || Inside(right, left))
        {
            Fail(new ArgumentException($"Compare-PcFolder needs two separate folders: {left} and {right}."), "PcCompareFolders");
            return;
        }
        if (Mirror && Mode == "TwoWay") WriteWarning("-Mirror applies to -Mode ToRight or ToLeft; comparing both ways without it.");
        _allNames = Name.All(n => n.Trim() is "*" or "*.*" or "");
        _name = _allNames ? _ => true : FindPcItemCommand.Masks(Name);
        if (Exclude.Any(e => e.Trim().Length > 0)) _excluded = FindPcItemCommand.Masks(Exclude);
        try { Walk(left, right, "", Depth); }
        finally { WriteProgress(new ProgressRecord(2, "Comparing", "Done") { RecordType = ProgressRecordType.Completed }); }
    }

    private string? Folder(string path)
    {
        try
        {
            var full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(path, out var provider, out _);
            if (provider.Name != "FileSystem") throw new ArgumentException($"Compare-PcFolder compares folders on disk: {path}");
            full = System.IO.Path.GetFullPath(full);
            if (!Directory.Exists(full)) throw new ItemNotFoundException("Folder not found: " + full);
            return full;
        }
        catch (Exception ex) when (ex is not PipelineStoppedException)
        {
            Fail(ex, "PcCompareFolder", path);
            return null;
        }
    }

    private void Fail(Exception ex, string id, object? target = null) =>
        WriteError(new ErrorRecord(ex, id, ex is ItemNotFoundException ? ErrorCategory.ObjectNotFound : ErrorCategory.InvalidArgument, target));

    private static bool Same(string a, string b) => string.Equals(a.TrimEnd('\\'), b.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
    private static bool Inside(string path, string folder) => path.TrimEnd('\\').StartsWith(folder.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);

    private Dictionary<string, FileSystemInfo> List(string dir)
    {
        var d = new Dictionary<string, FileSystemInfo>(StringComparer.OrdinalIgnoreCase);
        if (!Directory.Exists(dir)) return d;
        try
        {
            foreach (var fsi in new DirectoryInfo(dir).EnumerateFileSystemInfos("*", Children))
                if (!_excluded(fsi.Name)) d[fsi.Name] = fsi;
        }
        catch (Exception ex) when (ex is not PipelineStoppedException) { WriteWarning($"Not compared: {dir}: {ex.Message}"); }
        return d;
    }

    private static bool IsLink(FileSystemInfo f) => CloudFiles.IsLink(f);

    private void Walk(string left, string right, string rel, int depth)
    {
        if (Stopping) return;
        Progress(rel);
        var l = List(left);
        var r = List(right);
        var names = l.Keys.Union(r.Keys, StringComparer.OrdinalIgnoreCase).Order(StringComparer.OrdinalIgnoreCase).ToList();
        // This folder's items by name, then its subfolders' (depth first, so the output groups by folder).
        var subfolders = new List<string>();
        foreach (var name in names)
        {
            if (Stopping) return;
            l.TryGetValue(name, out var a);
            r.TryGetValue(name, out var b);
            var path = rel.Length == 0 ? name : rel + "\\" + name;
            var lp = System.IO.Path.Combine(left, name);
            var rp = System.IO.Path.Combine(right, name);
            var aDir = a is DirectoryInfo;
            var bDir = b is DirectoryInfo;
            if ((a is null || aDir) && (b is null || bDir))
            {
                // Folders: below the depth limit they are left out entirely.
                if (depth == 0) continue;
                if (a is not null && b is not null)
                {
                    if (IsLink(a) || IsLink(b)) WriteWarning($"Not followed (junction or link): {path}");
                    else subfolders.Add(name);
                    continue;
                }
                // On one side only: one item for the whole folder, unless masks pick files inside it.
                var one = (a ?? b)!;
                if (!_allNames && !IsLink(one))
                {
                    subfolders.Add(name);
                    continue;
                }
                Emit(path, a is not null ? "LeftOnly" : "RightOnly", lp, rp, a, b, folder: true);
                continue;
            }
            if (aDir || bDir)
            {
                Emit(path, "Differs", lp, rp, a, b, folder: true, note: aDir ? "A folder on the left, a file on the right" : "A file on the left, a folder on the right");
                continue;
            }
            if (!_name(name)) continue;
            _files++;
            if (a is null) Emit(path, "RightOnly", lp, rp, a, b);
            else if (b is null) Emit(path, "LeftOnly", lp, rp, a, b);
            else CompareFiles(path, (FileInfo)a, (FileInfo)b);
        }
        foreach (var name in subfolders)
        {
            if (Stopping) return;
            Walk(System.IO.Path.Combine(left, name), System.IO.Path.Combine(right, name), rel.Length == 0 ? name : rel + "\\" + name, depth < 0 ? -1 : depth - 1);
        }
    }

    private void CompareFiles(string path, FileInfo a, FileInfo b)
    {
        var diff = (a.LastWriteTimeUtc - b.LastWriteTimeUtc).TotalSeconds;
        var sameTime = Math.Abs(diff) <= Tolerance || (IgnoreHourShift && Math.Abs(Math.Abs(diff) - 3600) <= Tolerance);
        string status;
        var note = "";
        if (Content && a.Length == b.Length)
        {
            Progress(path, force: true);
            bool? same;
            try { same = PcHash.SameContent(a.FullName, b.FullName, () => Stopping); }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                Emit(path, "Error", a.FullName, b.FullName, a, b, note: ex.Message);
                return;
            }
            if (same is null) return;
            status = same.Value ? "Equal" : sameTime ? "Differs" : diff > 0 ? "LeftNewer" : "RightNewer";
            if (same.Value && !sameTime) note = "Same content, other dates";
        }
        else if (sameTime) status = a.Length == b.Length ? "Equal" : "Differs";
        else status = diff > 0 ? "LeftNewer" : "RightNewer";
        if (status == "Equal" && !IncludeEqual) return;
        Emit(path, status, a.FullName, b.FullName, a, b, note: note);
    }

    private void Emit(string path, string status, string lp, string rp, FileSystemInfo? a, FileSystemInfo? b, bool folder = false, string note = "")
    {
        var action = Suggest(status, folder && (a is DirectoryInfo) != (b is DirectoryInfo) && a is not null && b is not null);
        WriteObject(new CompareItem
        {
            Path = path,
            Status = status,
            Action = action,
            SuggestedAction = action,
            IsFolder = folder,
            LeftPath = lp,
            RightPath = rp,
            LeftExists = a is not null,
            RightExists = b is not null,
            LeftLength = (a as FileInfo)?.Length,
            RightLength = (b as FileInfo)?.Length,
            LeftTime = a?.LastWriteTime,
            RightTime = b?.LastWriteTime,
            Note = note,
        });
    }

    /// <summary>The suggested action for a status, by -Mode and -Mirror. A file against a folder is never suggested.</summary>
    private string Suggest(string status, bool typeClash)
    {
        if (status == "Equal") return "None";
        if (status == "Error" || typeClash) return "Skip";
        var mirror = Mirror && Mode != "TwoWay";
        return (Mode.ToUpperInvariant(), status) switch
        {
            ("TWOWAY", "LeftOnly" or "LeftNewer") => "ToRight",
            ("TWOWAY", "RightOnly" or "RightNewer") => "ToLeft",
            ("TWOWAY", _) => "Skip",
            ("TORIGHT", "LeftOnly" or "LeftNewer" or "Differs") => "ToRight",
            ("TORIGHT", "RightNewer") => mirror ? "ToRight" : "Skip",
            ("TORIGHT", "RightOnly") => mirror ? "DeleteRight" : "Skip",
            ("TOLEFT", "RightOnly" or "RightNewer" or "Differs") => "ToLeft",
            ("TOLEFT", "LeftNewer") => mirror ? "ToLeft" : "Skip",
            ("TOLEFT", "LeftOnly") => mirror ? "DeleteLeft" : "Skip",
            _ => "Skip",
        };
    }

    private void Progress(string current, bool force = false)
    {
        var now = _clock.ElapsedMilliseconds;
        if (!force && now - _lastProgress < 200) return;
        _lastProgress = now;
        WriteProgress(new ProgressRecord(2, "Comparing", $"{_files} files") { CurrentOperation = current });
    }
}

/// <summary>
/// Carries out the actions of Compare-PcFolder's items: copies ToRight/ToLeft items (folders whole), and with
/// -Delete sends DeleteLeft/DeleteRight items to the Recycle Bin. An item whose source (or, for a delete, the item
/// itself) changed since the compare is skipped with a warning. A target that existed at the compare and did not
/// change is overwritten without asking; any other existing target is asked about in the app (-Force: never).
/// <example>Compare-PcFolder C:\src D:\backup -Mode ToRight | Sync-PcFolder</example>
/// </summary>
[Cmdlet(VerbsData.Sync, "PcFolder", SupportsShouldProcess = true)]
public sealed class SyncPcFolderCommand : PcTransferBase
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true)]
    [AllowEmptyCollection]
    public PSObject[] InputObject { get; set; } = [];

    /// <summary>Carry out DeleteLeft and DeleteRight actions (to the Recycle Bin); without it they are left alone.</summary>
    [Parameter]
    public SwitchParameter Delete { get; set; }

    protected override string Activity => "Synchronizing";

    private readonly List<CompareItem> _items = [];

    protected override void ProcessRecord()
    {
        foreach (var o in InputObject)
        {
            if (o is null) continue;
            try { _items.Add(CompareItem.From(o)); }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex, "PcSyncItem", ErrorCategory.InvalidArgument, o));
            }
        }
    }

    /// <summary>Whether one side is still as the compare found it.</summary>
    internal static bool Unchanged(string path, bool existed, bool folder, long? length, DateTime? time)
    {
        if (!existed) return !File.Exists(path) && !Directory.Exists(path);
        if (folder) return Directory.Exists(path);
        var f = new FileInfo(path);
        if (!f.Exists) return false;
        if (length is { } l && f.Length != l) return false;
        return time is not { } t || Math.Abs((f.LastWriteTime - t).TotalSeconds) < 1;
    }

    protected override void EndProcessing()
    {
        InitPolicy();
        var pairs = new List<(string src, string dst)>();
        var replace = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var deletes = new List<string>();
        int changed = 0, undeleted = 0;
        foreach (var it in _items)
        {
            switch (it.Action)
            {
                case "ToRight":
                case "ToLeft":
                {
                    var toRight = it.Action == "ToRight";
                    var (src, dst) = toRight ? (it.LeftPath, it.RightPath) : (it.RightPath, it.LeftPath);
                    var srcOk = toRight
                        ? it.LeftExists && Unchanged(src, true, it.IsFolder, it.LeftLength, it.LeftTime)
                        : it.RightExists && Unchanged(src, true, it.IsFolder, it.RightLength, it.RightTime);
                    if (src.Length == 0 || dst.Length == 0 || !srcOk)
                    {
                        changed++;
                        WriteWarning($"Skipped, changed since the compare: {it.Path}");
                        continue;
                    }
                    if (!ShouldProcess(dst, toRight ? "Copy from the left" : "Copy from the right")) continue;
                    var dstOk = toRight
                        ? it.RightExists && Unchanged(dst, true, false, it.RightLength, it.RightTime)
                        : it.LeftExists && Unchanged(dst, true, false, it.LeftLength, it.LeftTime);
                    if (dstOk && !it.IsFolder) replace.Add(dst);
                    pairs.Add((src, dst));
                    break;
                }
                case "DeleteLeft":
                case "DeleteRight":
                {
                    if (!Delete)
                    {
                        undeleted++;
                        continue;
                    }
                    var left = it.Action == "DeleteLeft";
                    var path = left ? it.LeftPath : it.RightPath;
                    var ok = left
                        ? it.LeftExists && Unchanged(path, true, it.IsFolder, it.LeftLength, it.LeftTime)
                        : it.RightExists && Unchanged(path, true, it.IsFolder, it.RightLength, it.RightTime);
                    if (!ok)
                    {
                        changed++;
                        WriteWarning($"Not deleted, changed since the compare: {path}");
                        continue;
                    }
                    if (ShouldProcess(path, "Move to the Recycle Bin")) deletes.Add(path);
                    break;
                }
            }
        }

        var copied = 0;
        var deleted = 0;
        try
        {
            foreach (var (_, dst) in pairs)
            {
                if (System.IO.Path.GetDirectoryName(dst) is { Length: > 0 } parent && !Directory.Exists(parent))
                {
                    try { Directory.CreateDirectory(parent); }
                    catch (Exception ex) when (ex is not PipelineStoppedException) { Fail(parent, ex); }
                }
            }
            if (pairs.Count > 0) copied = CopyTrees(pairs, replace).Count;
            for (var i = 0; i < deletes.Count && !Stopping; i++)
            {
                var path = deletes[i];
                Report($"Deleting {i + 1} of {deletes.Count}", System.IO.Path.GetFileName(path), 100 * i / deletes.Count, force: true);
                try
                {
                    if (Directory.Exists(path))
                        Microsoft.VisualBasic.FileIO.FileSystem.DeleteDirectory(path, Microsoft.VisualBasic.FileIO.UIOption.OnlyErrorDialogs, Microsoft.VisualBasic.FileIO.RecycleOption.SendToRecycleBin);
                    else
                        Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile(path, Microsoft.VisualBasic.FileIO.UIOption.OnlyErrorDialogs, Microsoft.VisualBasic.FileIO.RecycleOption.SendToRecycleBin);
                    deleted++;
                }
                catch (Exception ex) when (ex is not PipelineStoppedException) { Fail(path, ex); }
            }
        }
        catch (OverwriteCancelledException ex) { Cancelled(ex); }
        finally
        {
            WriteProgress(new ProgressRecord(1, Activity, "Done") { RecordType = ProgressRecordType.Completed });
        }
        if (undeleted > 0) WriteWarning($"{undeleted} items marked for deletion were left alone (use -Delete).");
        WriteObject(new PSObject(new SyncSummary(copied, pairs.Count, deleted, deletes.Count, changed)));
    }
}

/// <summary>What Sync-PcFolder did.</summary>
public sealed record SyncSummary(int Copied, int ToCopy, int Deleted, int ToDelete, int Changed)
{
    public override string ToString() =>
        $"Copied {Copied} of {ToCopy} items, deleted {Deleted} of {ToDelete}" + (Changed > 0 ? $", {Changed} changed since the compare (skipped)" : "") + ".";
}
