namespace PwshCommander.Bridge;

/// <summary>
/// An archive's entries by name (ignoring case, as Windows would on disk). Of several entries with one name the last
/// one counts, as when unpacking. Folders may exist only through the names of the entries below them.
/// </summary>
internal sealed class ArchiveIndex
{
    public string File { get; }
    public ArchiveFormat Format { get; }
    /// <summary>The entries that count, in archive order.</summary>
    public IReadOnlyList<ArchiveItem> Items { get; }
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
        foreach (var raw in all)
        {
            if (raw.Name.Length == 0) continue;
            var item = raw;
            if (raw.IsLink)
            {
                item = stored.TryGetValue(raw.LinkTarget ?? "", out var t)
                    ? raw with { Target = t.Target ?? t, Size = t.Size }
                    : raw with { Kind = ArchiveItemKind.Skipped };
            }
            if (item.Kind is ArchiveItemKind.File or ArchiveItemKind.HardLink) stored[item.Name] = item;
            _byName[item.Name] = item;
            for (var i = item.Name.IndexOf('/'); i >= 0; i = item.Name.IndexOf('/', i + 1)) _folders.Add(item.Name[..i]);
            if (item.IsFolder) _folders.Add(item.Name);
        }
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

    /// <summary>The content of a file in an archive.</summary>
    public static Stream Content(ArchiveIndex index, ArchiveItem item, TimeSpan? wait)
    {
        var reader = index.OpenReader();
        try
        {
            using var s = new OwningStream(reader.Open(item.Target ?? item), reader);
            var copy = TempCopy.Create();
            s.CopyTo(copy);
            copy.Position = 0;
            return copy;
        }
        catch
        {
            reader.Dispose();
            throw;
        }
    }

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
