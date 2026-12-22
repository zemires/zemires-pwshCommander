// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Bridge;

/// <summary>
/// An archive's entries by name (ignoring case, as Windows would on disk). Of several entries with one name the last
/// one counts, as when unpacking. Folders may exist only through the names of the entries below them.
/// </summary>
internal sealed class ArchiveIndex : IArchiveView
{
    public string File { get; }
    public ArchiveFormat Format { get; }
    /// <summary>The entries that count, in archive order.</summary>
    public IReadOnlyList<ArchiveItem> Items { get; }
    /// <summary>All entries, also those hidden behind a later one of the same name: Raw[i].Index is i.</summary>
    public IReadOnlyList<ArchiveItem> Raw { get; }
    public bool Sequential { get; }
    public bool CanChange => ArchiveReaders.CanChange(File, Format);

    private readonly Dictionary<string, ArchiveItem> _byName = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _folders = new(StringComparer.OrdinalIgnoreCase);

    public ArchiveIndex(string file, ArchiveFormat format, bool sequential, IReadOnlyList<ArchiveItem> all)
    {
        File = file;
        Format = format;
        Sequential = sequential;
        // Hard links: resolved while going through the archive, since a link means the file stored before it.
        var stored = new Dictionary<string, ArchiveItem>(StringComparer.Ordinal);
        var resolved = new List<ArchiveItem>(all.Count);
        foreach (var raw in all)
        {
            if (raw.Name.Length == 0)
            {
                resolved.Add(raw);
                continue;
            }
            var item = raw;
            if (raw.IsLink)
            {
                item = stored.TryGetValue(raw.LinkTarget ?? "", out var t)
                    ? raw with { Target = t.Target ?? t, Size = t.Size }
                    : raw with { Kind = ArchiveItemKind.Skipped };
            }
            if (item.Kind is ArchiveItemKind.File or ArchiveItemKind.HardLink) stored[item.Name] = item;
            resolved.Add(item);
            _byName[item.Name] = item;
            for (var i = item.Name.IndexOf('/'); i >= 0; i = item.Name.IndexOf('/', i + 1)) _folders.Add(item.Name[..i]);
            if (item.IsFolder) _folders.Add(item.Name);
        }
        Raw = resolved;
        Items = _byName.Values.OrderBy(i => i.Index).ToList();
    }

    public ArchiveItem? Find(string name) => _byName.GetValueOrDefault(name);

    public bool IsFolder(string inner) => inner.Length == 0 || _folders.Contains(inner);

    /// <summary>Whether path names a file: an entry that is not a folder.</summary>
    public ArchiveItem? FindFile(string name) => Find(name) is { IsFolder: false } f ? f : null;

    /// <summary>The entries at or below inner, in archive order.</summary>
    public IEnumerable<ArchiveItem> Under(string inner)
    {
        if (inner.Length == 0) return Items;
        var prefix = inner + "/";
        return Items.Where(i => i.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || i.Name.Equals(inner, StringComparison.OrdinalIgnoreCase));
    }

    public IArchiveReader OpenReader() => ArchiveReaders.Open(File, Format);
}

/// <summary>Content over the limit given to <see cref="ArchiveCache.Content"/>.</summary>
internal sealed class ContentTooLargeException() : IOException("The file is too large to be unpacked for this");

/// <summary>The archive is still being read in the background; asking again later succeeds.</summary>
internal sealed class ArchiveBusyException() : TimeoutException("Still reading the archive, try again in a moment");

/// <summary>
/// What was read from archives lately. Listing a compressed tar means decoding all of it, so its entries are kept for
/// the next folder step. An archive that changed (length or time) is read again.
/// </summary>
internal static class ArchiveCache
{
    private const int MaxIndexes = 8;
    private static readonly LinkedList<(string Key, Task<ArchiveIndex> Task)> Indexes = new(); // last used first

    private static string Key(string file)
    {
        var info = new FileInfo(file);
        return $"{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}".ToLowerInvariant();
    }

    /// <summary>The archive's entries. With wait, a <see cref="ArchiveBusyException"/> when reading takes longer; it goes on.</summary>
    public static ArchiveIndex Index(string file, TimeSpan? wait = null)
    {
        file = Path.GetFullPath(file);
        var key = Key(file);
        Task<ArchiveIndex> task;
        lock (Indexes)
        {
            var node = Indexes.First;
            while (node is not null && node.Value.Key != key) node = node.Next;
            if (node is not null && !node.Value.Task.IsFaulted) Indexes.Remove(node);
            else
            {
                if (node is not null) Indexes.Remove(node);
                node = new((key, Task.Factory.StartNew(() => Read(file), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default)));
            }
            Indexes.AddFirst(node);
            while (Indexes.Count > MaxIndexes) Indexes.RemoveLast();
            task = node.Value.Task;
        }
        return Wait(task, wait);
    }

    private static ArchiveIndex Read(string file)
    {
        var format = ArchiveReaders.FormatOf(file);
        try
        {
            using var reader = ArchiveReaders.Open(file, format);
            return new ArchiveIndex(file, format, reader.Sequential, reader.ReadItems());
        }
        catch (Exception ex) when (ArchiveReaders.Translate(ex) is { } better) { throw better; }
    }

    // ------------------------------------------------------------------ decoded copies

    private const int MaxCopies = 4;
    /// <summary>How long a decoded copy (and the archive it came from) stays open after its last use.</summary>
    private static readonly TimeSpan Idle = TimeSpan.FromSeconds(20);

    private sealed class Copy
    {
        public required string Key;
        public required long Limit;
        public required Task<FileStream> Task;
        public required CancellationTokenSource Stop;
        public long Used = Environment.TickCount64;
        /// <summary>Requests waiting for it or opening it (under the lock on Copies).</summary>
        public int Waiting;
        public void Drop()
        {
            Stop.Cancel();
            Task.ContinueWith(t => { if (t.IsCompletedSuccessfully) t.Result.Dispose(); }, TaskScheduler.Default);
        }
    }

    /// <summary>A pass over an archive that stopped after a file: the next one further on continues it.</summary>
    private sealed class Pass(string key, IArchiveReader reader) : IDisposable
    {
        public string Key { get; } = key;
        public IArchiveWalk Walk { get; } = reader.Walk();
        public int At { get; set; } = -1;
        public void Dispose()
        {
            Walk.Dispose();
            reader.Dispose();
        }
    }

    private static readonly List<Copy> Copies = new();
    private static Pass? _pass;
    private static Timer? _timer;

    /// <summary>
    /// The content of a file in an archive as a seekable stream: a decoded copy in a temporary file, kept for a while.
    /// It is what the viewer reads ranges from. With wait, an <see cref="ArchiveBusyException"/> when decoding takes
    /// longer; it goes on in the background, until nobody has asked for it for a while. limit: the most bytes to
    /// decode, else a <see cref="ContentTooLargeException"/>.
    /// </summary>
    public static FileStream Content(ArchiveIndex index, ArchiveItem item, TimeSpan? wait, long limit = long.MaxValue)
    {
        item = item.Target ?? item;
        var archive = Key(index.File);
        var key = $"{archive}|{item.Index}";
        Copy copy;
        lock (Copies)
        {
            Copies.RemoveAll(c => c.Task.IsFaulted || c.Task.IsCanceled);
            // One being decoded for a smaller limit may still fail: it is not shared.
            copy = Copies.Find(c => c.Key == key && (c.Task.IsCompleted || c.Limit >= limit))!;
            if (copy is null)
            {
                while (Copies.Count >= MaxCopies)
                {
                    var oldest = Copies.Where(c => c.Waiting == 0).MinBy(c => c.Used);
                    if (oldest is null) break;
                    Copies.Remove(oldest);
                    oldest.Drop();
                }
                var stop = new CancellationTokenSource();
                copy = new Copy
                {
                    Key = key,
                    Limit = limit,
                    Stop = stop,
                    Task = Task.Factory.StartNew(() => Decode(index, archive, item, limit, stop.Token), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default),
                };
                Copies.Add(copy);
            }
            copy.Used = Environment.TickCount64;
            copy.Waiting++;
            _timer ??= new Timer(_ => Sweep(Idle));
            _timer.Change(Idle, Idle);
        }
        try
        {
            var file = Wait(copy.Task, wait);
            return new FileStream(file.Name, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16);
        }
        finally
        {
            lock (Copies)
            {
                copy.Used = Environment.TickCount64;
                copy.Waiting--;
            }
        }
    }

    /// <summary>Free space a copy leaves on the disk with the temporary files.</summary>
    private const long KeepFree = 1L << 30;

    private static void Fill(Stream from, FileStream copy, long limit, CancellationToken stop)
    {
        var drive = new DriveInfo(Path.GetPathRoot(copy.Name)!);
        var buffer = new byte[1 << 17];
        long total = 0, check = 0;
        for (int n; (n = from.Read(buffer)) > 0;)
        {
            stop.ThrowIfCancellationRequested();
            if ((total += n) > limit) throw new ContentTooLargeException();
            if (total > check)
            {
                if (drive.AvailableFreeSpace < KeepFree) throw new IOException("Not enough free disk space to unpack the file for viewing");
                check = total + (64 << 20);
            }
            copy.Write(buffer, 0, n);
        }
    }

    private static FileStream Decode(ArchiveIndex index, string archive, ArchiveItem item, long limit, CancellationToken stop)
    {
        var copy = TempCopy.Create();
        try
        {
            if (!index.Sequential)
            {
                using var reader = index.OpenReader();
                using var s = reader.Open(item);
                Fill(s, copy, limit, stop);
            }
            else
            {
                var pass = Interlocked.Exchange(ref _pass, null);
                if (pass is not null && (pass.Key != archive || pass.At >= item.Index))
                {
                    pass.Dispose();
                    pass = null;
                }
                pass ??= new Pass(archive, index.OpenReader());
                try
                {
                    while (pass.At != item.Index)
                    {
                        stop.ThrowIfCancellationRequested();
                        if ((pass.At = pass.Walk.Next()) < 0) throw new InvalidDataException("The archive ends before " + item.Name);
                    }
                    using (var s = pass.Walk.Open()) Fill(s, copy, limit, stop);
                }
                catch
                {
                    pass.Dispose();
                    throw;
                }
                Interlocked.Exchange(ref _pass, pass)?.Dispose();
            }
            copy.Flush();
            return copy;
        }
        catch (Exception ex)
        {
            copy.Dispose();
            if (ArchiveReaders.Translate(ex) is { } better) throw better;
            throw;
        }
    }

    private static void Sweep(TimeSpan idle)
    {
        lock (Copies)
        {
            // One still being decoded gets more time: whoever was told to try again may do so.
            bool Old(Copy c) => Environment.TickCount64 - c.Used >= (long)idle.TotalMilliseconds * (c.Task.IsCompleted ? 1 : 3);
            foreach (var c in Copies.Where(c => c.Waiting == 0 && Old(c)).ToList())
            {
                Copies.Remove(c);
                c.Drop();
            }
            if (Copies.Count > 0) return;
            _timer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }
        Interlocked.Exchange(ref _pass, null)?.Dispose();
    }

    /// <summary>Drops the decoded copies now (tests).</summary>
    public static void CloseCopies() => Sweep(TimeSpan.Zero);

    internal static T Wait<T>(Task<T> task, TimeSpan? wait)
    {
        // The tests shorten the wait to see the message.
        if (wait is not null && int.TryParse(Environment.GetEnvironmentVariable("PWSHCMD_ARCHIVE_WAIT_MS"), out var ms)) wait = TimeSpan.FromMilliseconds(ms);
        if (wait is { } w)
        {
            try { if (!task.Wait(w)) throw new ArchiveBusyException(); }
            catch (AggregateException) { /* rethrown as itself below */ }
        }
        return task.GetAwaiter().GetResult();
    }
}
