// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Management.Automation;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace PwshCommander.Bridge;

// Disk usage (#33, plugin API 1.6; docs/design/specs/2026-12-19-disk-usage-design.md): a parallel walk of a folder
// tree that reads each folder's entries with GetFileInformationByHandleEx(FileFullDirectoryInfo), so every file's
// length and size on disk come without a call per file. Used by Get-PcFolderUsage, the panel's usage view (the
// `usage` op, UsageWalks) and Space (Lister.DirSize).

/// <summary>A folder of a walk: its totals (itself and everything below) and its subfolders.</summary>
public sealed class UsageNode
{
    internal UsageNode(string name, UsageNode? parent) { Name = name; Parent = parent; }

    public string Name { get; }
    internal UsageNode? Parent;
    private List<UsageNode>? _children;

    /// <summary>Size on disk (allocated bytes) of everything below.</summary>
    public long Size => Interlocked.Read(ref _size);
    /// <summary>Logical length of everything below.</summary>
    public long Length => Interlocked.Read(ref _length);
    public long Files => Interlocked.Read(ref _files);
    public long Folders => Interlocked.Read(ref _folders);
    /// <summary>Folders below (or this one) that could not be read.</summary>
    public long Inaccessible => Interlocked.Read(ref _inaccessible);
    /// <summary>Every folder below has been read.</summary>
    public bool Done => Volatile.Read(ref _pending) == 0;

    internal long _size, _length, _files, _folders, _inaccessible;
    /// <summary>This folder's own files (not below): kept so a re-read of the folder can correct the totals.</summary>
    internal long OwnSize, OwnLength, OwnFiles;
    /// <summary>1 for its own read plus one per subfolder not done yet.</summary>
    internal int _pending = 1;

    public UsageNode[] Children()
    {
        lock (this) return _children is null ? [] : [.. _children];
    }

    internal void AddChild(UsageNode c)
    {
        lock (this) (_children ??= []).Add(c);
    }

    internal UsageNode? Child(string name)
    {
        lock (this)
            return _children?.Find(c => string.Equals(c.Name, name, StringComparison.OrdinalIgnoreCase));
    }

    internal bool Replace(UsageNode old, UsageNode? with)
    {
        lock (this)
        {
            var i = _children?.IndexOf(old) ?? -1;
            if (i < 0) return false;
            if (with is null) _children!.RemoveAt(i);
            else { _children![i] = with; with.Parent = this; }
            return true;
        }
    }

    /// <summary>Adds to this folder and every folder above it.</summary>
    internal void AddUp(long size, long length, long files, long folders, long inaccessible)
    {
        for (var n = this; n is not null; n = n.Parent)
        {
            if (size != 0) Interlocked.Add(ref n._size, size);
            if (length != 0) Interlocked.Add(ref n._length, length);
            if (files != 0) Interlocked.Add(ref n._files, files);
            if (folders != 0) Interlocked.Add(ref n._folders, folders);
            if (inaccessible != 0) Interlocked.Add(ref n._inaccessible, inaccessible);
        }
    }
}

/// <summary>A file read from a folder's entries.</summary>
public readonly record struct UsageFile(string Name, long Size, long Length, int Attributes);

public static class FolderWalk
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int infoClass, IntPtr buffer, uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(SafeFileHandle h, uint code, ref StoragePropertyQuery input, int inSize, out SeekPenaltyDescriptor output, int outSize, out int returned, IntPtr overlapped);

    [StructLayout(LayoutKind.Sequential)]
    private struct StoragePropertyQuery { public int PropertyId; public int QueryType; public int Extra; }

    [StructLayout(LayoutKind.Sequential)]
    private struct SeekPenaltyDescriptor { public int Version; public int Size; [MarshalAs(UnmanagedType.U1)] public bool IncursSeekPenalty; }

    private const int FileFullDirectoryInfo = 14, FileFullDirectoryRestartInfo = 15;
    private const uint FILE_LIST_DIRECTORY = 0x0001, FILE_SHARE_ALL = 7, OPEN_EXISTING = 3, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    private const int AttrDirectory = 0x10, AttrReparsePoint = 0x400;
    internal const int BufferSize = 64 * 1024;

    /// <summary>The path for CreateFile: long paths allowed (\\?\, \\?\UNC\).</summary>
    private static string Long(string dir) =>
        dir.StartsWith(@"\\?\", StringComparison.Ordinal) ? dir
        : dir.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + dir[2..]
        : @"\\?\" + dir;

    /// <summary>
    /// Reads one folder's entries: each file and each subfolder that is no junction or folder link (those are not
    /// followed; the folders of a cloud root are reparse points too, but no links). False when the folder cannot be opened.
    /// </summary>
    internal static bool Read(string dir, IntPtr buf, Action<UsageFile> file, Action<string> folder)
    {
        using var h = CreateFileW(Long(dir), FILE_LIST_DIRECTORY, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
        if (h.IsInvalid) return false;
        var cls = FileFullDirectoryRestartInfo;
        while (GetFileInformationByHandleEx(h, cls, buf, BufferSize))
        {
            cls = FileFullDirectoryInfo;
            var off = 0;
            while (true)
            {
                var p = buf + off;
                // FILE_FULL_DIR_INFO: NextEntryOffset 0, EndOfFile 40, AllocationSize 48, FileAttributes 56,
                // FileNameLength 60, EaSize 64 (of a reparse point: its tag), FileName 68.
                var next = Marshal.ReadInt32(p, 0);
                var attr = Marshal.ReadInt32(p, 56);
                var name = Marshal.PtrToStringUni(p + 68, Marshal.ReadInt32(p, 60) / 2);
                if ((attr & AttrDirectory) != 0)
                {
                    if (name != "." && name != ".." && ((attr & AttrReparsePoint) == 0 || !IsLinkTag(Marshal.ReadInt32(p, 64)))) folder(name);
                }
                else file(new UsageFile(name, Marshal.ReadInt64(p, 48), Marshal.ReadInt64(p, 40), attr));
                if (next == 0) break;
                off += next;
            }
        }
        return true;
    }

    /// <summary>A reparse tag that names another place (the name surrogate bit: junction, symbolic link), or an unknown one.</summary>
    private static bool IsLinkTag(int tag) => tag == 0 || (tag & 0x20000000) != 0;

    /// <summary>One folder's files (not below), or null when it cannot be read.</summary>
    public static List<UsageFile>? Files(string dir)
    {
        var buf = Marshal.AllocHGlobal(BufferSize);
        try
        {
            var files = new List<UsageFile>();
            return Read(dir, buf, files.Add, _ => { }) ? files : null;
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    /// <summary>
    /// Threads for a walk: 2 on a disk with a seek penalty (more seeks would be slower), else up to 8 (SSDs and
    /// network shares, where the time goes into round trips).
    /// </summary>
    public static int Threads(string path)
    {
        var max = Math.Clamp(Environment.ProcessorCount, 2, 8);
        try
        {
            var root = Path.GetPathRoot(path);
            if (root is not { Length: >= 2 } || root[1] != ':') return max;
            using var h = CreateFileW(@"\\.\" + root[..2], 0, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (h.IsInvalid) return max;
            // IOCTL_STORAGE_QUERY_PROPERTY, StorageDeviceSeekPenaltyProperty (7), PropertyStandardQuery.
            var q = new StoragePropertyQuery { PropertyId = 7, QueryType = 0 };
            if (DeviceIoControl(h, 0x2D1400, ref q, Marshal.SizeOf<StoragePropertyQuery>(), out var d, Marshal.SizeOf<SeekPenaltyDescriptor>(), out _, IntPtr.Zero)
                && d.IncursSeekPenalty)
                return 2;
        }
        catch { /* unknown: SSD-like */ }
        return max;
    }

    /// <summary>The full path of a folder on disk, or an error naming why it cannot be walked.</summary>
    public static string Folder(string path)
    {
        var full = Path.GetFullPath(path);
        if (!Directory.Exists(full)) throw new DirectoryNotFoundException("Not a folder: " + path);
        return full;
    }

    /// <summary>
    /// Walks the tree under <paramref name="root"/> (a new node, not linked yet) on <paramref name="threads"/> threads
    /// and returns when it is done or cancelled. Totals grow while it runs, so a reader sees them climb; a folder is
    /// Done once everything below it has been read.
    /// </summary>
    public static void Walk(UsageNode root, string path, int threads, CancellationToken ct)
    {
        var queue = new BlockingCollection<(UsageNode node, string path)>(new ConcurrentStack<(UsageNode, string)>());
        long work = 1;
        queue.Add((root, path));
        void Worker()
        {
            var buf = Marshal.AllocHGlobal(BufferSize);
            try
            {
                foreach (var (node, dir) in queue.GetConsumingEnumerable(ct))
                {
                    long size = 0, length = 0, files = 0, folders = 0;
                    var ok = Read(dir, buf, f => { size += f.Size; length += f.Length; files++; }, name =>
                    {
                        var child = new UsageNode(name, node);
                        node.AddChild(child);
                        Interlocked.Increment(ref node._pending);
                        Interlocked.Increment(ref work);
                        folders++;
                        queue.Add((child, Path.Join(dir, name)));
                    });
                    node.OwnSize = size; node.OwnLength = length; node.OwnFiles = files;
                    node.AddUp(size, length, files, folders, ok ? 0 : 1);
                    Complete(node);
                    if (Interlocked.Decrement(ref work) == 0) queue.CompleteAdding();
                    if (ct.IsCancellationRequested) break;
                }
            }
            catch (OperationCanceledException) { }
            finally { Marshal.FreeHGlobal(buf); }
        }
        var workers = new Thread[Math.Max(1, threads)];
        for (var i = 0; i < workers.Length; i++)
        {
            workers[i] = new Thread(Worker) { IsBackground = true, Name = "pwshCommander usage" };
            workers[i].Start();
        }
        foreach (var w in workers) w.Join();
    }

    private static void Complete(UsageNode node)
    {
        for (var n = node; n is not null; n = n.Parent)
            if (Interlocked.Decrement(ref n._pending) != 0) return;
    }

    /// <summary>A folder's size on disk, length and counts (Space): one walk, waiting for it.</summary>
    public static UsageNode Measure(string path, CancellationToken ct = default)
    {
        var full = Folder(path);
        var root = new UsageNode(Path.GetFileName(full.TrimEnd('\\')), null);
        Walk(root, full, Threads(full), ct);
        return root;
    }

    /// <summary>The node at a path relative to the root ("" = the root), or null.</summary>
    public static UsageNode? Find(UsageNode root, string rel)
    {
        var n = root;
        foreach (var part in rel.Split('\\', StringSplitOptions.RemoveEmptyEntries))
        {
            var c = n.Child(part);
            if (c is null) return null;
            n = c;
        }
        return n;
    }

    /// <summary>
    /// A folder read again: its own files' totals are corrected (files added, deleted or grown since the walk) and
    /// returned. Only for a Done node, else the walk is still adding them.
    /// </summary>
    internal static List<UsageFile>? Remeasure(UsageNode node, string dir)
    {
        var files = Files(dir);
        if (files is null || !node.Done) return files;
        long size = 0, length = 0;
        foreach (var f in files) { size += f.Size; length += f.Length; }
        lock (node)
        {
            var (ds, dl, df) = (size - node.OwnSize, length - node.OwnLength, files.Count - node.OwnFiles);
            if (ds == 0 && dl == 0 && df == 0) return files;
            node.OwnSize = size; node.OwnLength = length; node.OwnFiles = files.Count;
            node.AddUp(ds, dl, df, 0, 0);
        }
        return files;
    }

    /// <summary>Swaps a freshly walked subtree in for the old one (null: the folder is gone), correcting the totals above.</summary>
    internal static void Swap(UsageNode parent, UsageNode? old, UsageNode? fresh)
    {
        if (old is not null && !parent.Replace(old, fresh)) return; // the tree changed meanwhile
        if (old is null && fresh is not null)
        {
            if (parent.Child(fresh.Name) is not null) return;
            fresh.Parent = parent;
            parent.AddChild(fresh);
        }
        long Sz(UsageNode? n) => n?.Size ?? 0;
        long Ln(UsageNode? n) => n?.Length ?? 0;
        long Fi(UsageNode? n) => n?.Files ?? 0;
        long Fo(UsageNode? n) => n is null ? 0 : n.Folders + 1;
        long In(UsageNode? n) => n?.Inaccessible ?? 0;
        parent.AddUp(Sz(fresh) - Sz(old), Ln(fresh) - Ln(old), Fi(fresh) - Fi(old), Fo(fresh) - Fo(old), In(fresh) - In(old));
    }
}

/// <summary>
/// The usage view's walks (the <c>usage</c> op): one tree per walk, kept until the view closes it. While anything
/// runs (the walk, or a folder walked again), <c>{t:'usage'}</c> events report progress every 250 ms and once at the end.
/// </summary>
public static class UsageWalks
{
    private sealed class State
    {
        public required int Id;
        public required string Path;
        public required UsageNode Root;
        public readonly CancellationTokenSource Cts = new();
        public readonly Stopwatch Clock = Stopwatch.StartNew();
        public int Running;
        public bool Stopped;
        public bool WalkDone;
        public long Ms;
    }

    private static readonly ConcurrentDictionary<int, State> Walks = new();
    private static int _next;
    /// <summary>At most this many trees are kept (two panels, plus some slack): the oldest is dropped.</summary>
    private const int MaxWalks = 4;

    public static object Start(string path)
    {
        var full = FolderWalk.Folder(path);
        var s = new State { Id = Interlocked.Increment(ref _next), Path = full, Root = new UsageNode(System.IO.Path.GetFileName(full.TrimEnd('\\')), null) };
        Walks[s.Id] = s;
        foreach (var old in Walks.Values.OrderBy(w => w.Id).Take(Math.Max(0, Walks.Count - MaxWalks))) Close(old.Id);
        Run(s, () =>
        {
            FolderWalk.Walk(s.Root, full, FolderWalk.Threads(full), s.Cts.Token);
            s.WalkDone = !s.Cts.IsCancellationRequested;
            s.Ms = s.Clock.ElapsedMilliseconds;
        });
        return new { walk = s.Id, path = full };
    }

    /// <summary>Runs work on its own thread, with progress events while anything of the walk runs.</summary>
    private static void Run(State s, Action work)
    {
        if (Interlocked.Increment(ref s.Running) == 1)
            new Thread(() =>
            {
                while (Volatile.Read(ref s.Running) > 0 && Walks.ContainsKey(s.Id))
                {
                    Thread.Sleep(250);
                    if (Volatile.Read(ref s.Running) > 0) Send(s);
                }
            }) { IsBackground = true, Name = "pwshCommander usage progress" }.Start();
        new Thread(() =>
        {
            try { work(); }
            catch (Exception ex) { Engine.Send(new { t = "log", level = "warn", message = "Disk usage: " + ex.Message }); }
            finally
            {
                Interlocked.Decrement(ref s.Running);
                if (Walks.ContainsKey(s.Id)) Send(s);
            }
        }) { IsBackground = true, Name = "pwshCommander usage" }.Start();
    }

    private static void Send(State s) => Engine.Send(Event(s));

    private static object Event(State s) => new
    {
        t = "usage",
        walk = s.Id,
        done = s.WalkDone,
        running = Volatile.Read(ref s.Running) > 0,
        stopped = s.Stopped,
        size = s.Root.Size,
        length = s.Root.Length,
        files = s.Root.Files,
        folders = s.Root.Folders,
        inaccessible = s.Root.Inaccessible,
        ms = s.WalkDone ? s.Ms : s.Clock.ElapsedMilliseconds,
    };

    private static State Get(int id) =>
        Walks.TryGetValue(id, out var s) ? s : throw new InvalidOperationException("Disk usage: unknown walk " + id);

    /// <summary>The path relative to the walk's root, or null when it is not inside it.</summary>
    private static string? Rel(State s, string path)
    {
        var full = System.IO.Path.GetFullPath(path).TrimEnd('\\');
        var root = s.Path.TrimEnd('\\');
        if (string.Equals(full, root, StringComparison.OrdinalIgnoreCase)) return "";
        return full.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase) ? full[(root.Length + 1)..] : null;
    }

    private static object NodeReply(UsageNode n) => new
    {
        n = n.Name,
        size = n.Size,
        length = n.Length,
        files = n.Files,
        folders = n.Folders,
        inaccessible = n.Inaccessible,
        done = n.Done,
    };

    /// <summary>
    /// A folder of the walk: its totals, its subfolders' and, with <paramref name="files"/>, its files read again
    /// (which corrects its own totals once the walk is done). inside false: the path is not in the walk's tree.
    /// </summary>
    public static object Level(int id, string path, bool files)
    {
        var s = Get(id);
        var rel = Rel(s, path);
        var node = rel is null ? null : FolderWalk.Find(s.Root, rel);
        if (node is null) return new { walk = id, path, inside = false };
        var read = files ? FolderWalk.Remeasure(node, System.IO.Path.Join(s.Path, rel)) : null;
        return new
        {
            walk = id,
            path,
            inside = true,
            ev = Event(s),
            node = NodeReply(node),
            dirs = node.Children().Select(NodeReply).ToArray(),
            files = read?.Select(f => new { n = f.Name, size = f.Size, length = f.Length }).ToArray(),
        };
    }

    /// <summary>
    /// The panel listed a folder of the walk again: subfolders no longer there leave the tree, new ones are walked.
    /// Only once the walk is done (before, it is still finding them).
    /// </summary>
    public static object Sync(int id, string path, string[] names)
    {
        var s = Get(id);
        var rel = Rel(s, path);
        var node = rel is null ? null : FolderWalk.Find(s.Root, rel);
        if (node is null || !s.WalkDone || !node.Done) return new { walk = id, changed = false };
        var want = new HashSet<string>(names, StringComparer.OrdinalIgnoreCase);
        var changed = false;
        foreach (var c in node.Children().Where(c => !want.Contains(c.Name)))
        {
            FolderWalk.Swap(node, c, null);
            changed = true;
        }
        var dir = System.IO.Path.Join(s.Path, rel);
        foreach (var name in names.Where(n => node.Child(n) is null))
        {
            if (!Directory.Exists(System.IO.Path.Join(dir, name))) continue;
            changed = true;
            WalkAgain(s, node, null, System.IO.Path.Join(dir, name), name);
        }
        return new { walk = id, changed };
    }

    /// <summary>Ctrl+R: the folder walked again, swapped in when done. The root of the walk: a new walk.</summary>
    public static object Refresh(int id, string path)
    {
        var s = Get(id);
        var rel = Rel(s, path);
        if (rel is null) return new { walk = id, started = false };
        if (rel.Length == 0)
        {
            Close(id);
            return Start(s.Path);
        }
        var node = FolderWalk.Find(s.Root, rel);
        if (node?.Parent is null || !s.WalkDone) return new { walk = id, started = false };
        WalkAgain(s, node.Parent, node, System.IO.Path.Join(s.Path, rel), node.Name);
        return new { walk = id, started = true };
    }

    private static void WalkAgain(State s, UsageNode parent, UsageNode? old, string dir, string name) =>
        Run(s, () =>
        {
            var fresh = new UsageNode(name, null);
            FolderWalk.Walk(fresh, dir, FolderWalk.Threads(dir), s.Cts.Token);
            if (s.Cts.IsCancellationRequested) return;
            FolderWalk.Swap(parent, old, Directory.Exists(dir) ? fresh : null);
        });

    /// <summary>Esc while counting: the walk stops; what it found stays.</summary>
    public static object Stop(int id)
    {
        var s = Get(id);
        if (!s.WalkDone) s.Stopped = true;
        s.Cts.Cancel();
        return new { walk = id };
    }

    /// <summary>The view closed (or moved to another tree): the walk stops and its tree is dropped.</summary>
    public static object Close(int id)
    {
        if (Walks.TryRemove(id, out var s)) s.Cts.Cancel();
        return new { walk = id };
    }
}

/// <summary>One item of Get-PcFolderUsage: a folder (its totals below) or a file.</summary>
public sealed class PcFolderUsage
{
    public string Name { get; init; } = "";
    public string Path { get; init; } = "";
    public bool IsFolder { get; init; }
    /// <summary>Size on disk (allocated bytes).</summary>
    public long Size { get; init; }
    /// <summary>Logical length.</summary>
    public long Length { get; init; }
    /// <summary>Share of the parent's size on disk, in percent.</summary>
    public double Percent { get; init; }
    public long Files { get; init; }
    public long Folders { get; init; }
    public long Inaccessible { get; init; }
    /// <summary>1 for the folder's direct items, 2 for theirs…</summary>
    public int Depth { get; init; }
    /// <summary>-AsTree: the subfolders, largest first.</summary>
    public PcFolderUsage[]? Children { get; init; }
}

[Cmdlet(VerbsCommon.Get, "PcFolderUsage")]
[OutputType(typeof(PcFolderUsage))]
public sealed class GetPcFolderUsageCommand : PSCmdlet
{
    [Parameter(Position = 0, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName", "Path", "LP")]
    public string LiteralPath { get; set; } = ".";

    /// <summary>How deep items are written: 1 = the folder's own items.</summary>
    [Parameter]
    [ValidateRange(1, 64)]
    public int Depth { get; set; } = 1;

    /// <summary>One object for the folder, its subfolders in Children (all levels; files are not included).</summary>
    [Parameter]
    public SwitchParameter AsTree { get; set; }

    private CancellationTokenSource? _cts;

    protected override void ProcessRecord()
    {
        var full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(LiteralPath, out var provider, out _);
        if (provider.Name != "FileSystem")
            throw new PSArgumentException("Disk usage works on file-system folders only: " + LiteralPath);
        full = FolderWalk.Folder(full);
        var root = new UsageNode(System.IO.Path.GetFileName(full.TrimEnd('\\')), null);
        using var cts = _cts = new CancellationTokenSource();
        var walk = Task.Run(() => FolderWalk.Walk(root, full, FolderWalk.Threads(full), cts.Token));
        var clock = Stopwatch.StartNew();
        while (!walk.Wait(250))
        {
            if (Stopping) { cts.Cancel(); walk.Wait(); return; }
            WriteProgress(new ProgressRecord(3, "Disk usage", full)
            {
                StatusDescription = $"{root.Files:N0} files, {root.Folders:N0} folders, {FormatBytes(root.Size)} ({clock.Elapsed:m\\:ss})",
            });
        }
        WriteProgress(new ProgressRecord(3, "Disk usage", "Done") { RecordType = ProgressRecordType.Completed });
        if (Stopping) return;
        if (AsTree)
        {
            WriteObject(Tree(root, full, 0, root.Size));
            return;
        }
        foreach (var item in Items(root, full, 1)) WriteObject(item);
    }

    protected override void StopProcessing() => _cts?.Cancel();

    private static double Share(long size, long of) => of <= 0 ? 0 : Math.Round(100.0 * size / of, 1);

    private static PcFolderUsage FolderItem(UsageNode n, string path, int depth, long parentSize, PcFolderUsage[]? children = null) => new()
    {
        Name = n.Name,
        Path = path,
        IsFolder = true,
        Size = n.Size,
        Length = n.Length,
        Percent = Share(n.Size, parentSize),
        Files = n.Files,
        Folders = n.Folders,
        Inaccessible = n.Inaccessible,
        Depth = depth,
        Children = children,
    };

    private static PcFolderUsage Tree(UsageNode n, string path, int depth, long parentSize) =>
        FolderItem(n, path, depth, parentSize,
            [.. n.Children().OrderByDescending(c => c.Size).Select(c => Tree(c, System.IO.Path.Join(path, c.Name), depth + 1, n.Size))]);

    /// <summary>The folder's items, largest first, each folder followed by its own items while within -Depth.</summary>
    private IEnumerable<PcFolderUsage> Items(UsageNode node, string dir, int depth)
    {
        var items = new List<(PcFolderUsage item, UsageNode? sub)>();
        foreach (var c in node.Children()) items.Add((FolderItem(c, System.IO.Path.Join(dir, c.Name), depth, node.Size), c));
        foreach (var f in FolderWalk.Files(dir) ?? [])
            items.Add((new PcFolderUsage
            {
                Name = f.Name,
                Path = System.IO.Path.Join(dir, f.Name),
                Size = f.Size,
                Length = f.Length,
                Percent = Share(f.Size, node.Size),
                Files = 1,
                Depth = depth,
            }, null));
        foreach (var (item, sub) in items.OrderByDescending(x => x.item.Size))
        {
            yield return item;
            if (sub is not null && depth < Depth)
                foreach (var below in Items(sub, item.Path, depth + 1)) yield return below;
        }
    }

    internal static string FormatBytes(long b)
    {
        string[] units = ["B", "KB", "MB", "GB", "TB"];
        double v = b;
        var i = 0;
        while (v >= 1024 && i < units.Length - 1) { v /= 1024; i++; }
        return i == 0 ? $"{b} B" : $"{v:0.#} {units[i]}";
    }
}
