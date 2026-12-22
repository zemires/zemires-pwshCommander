using System.IO.Compression;

namespace PwshCommander.Bridge;

/// <summary>The entries of an archive by name: as read (<see cref="ArchiveIndex"/>) or as they are being changed.</summary>
internal interface IArchiveView
{
    ArchiveItem? Find(string name);
    /// <summary>The entries at and below inner, in archive order.</summary>
    IEnumerable<ArchiveItem> Under(string inner);
    bool IsFolder(string inner);
}

/// <summary>
/// An archive opened to be changed by one operation. A zip is changed as the operation goes and rewritten when
/// disposed. The other formats collect the changes (Staged) and write a new file in <see cref="Commit"/>; without it,
/// disposing leaves the archive as it was.
/// </summary>
internal interface IArchiveHandle : IArchiveView, IDisposable
{
    bool Staged { get; }
    void Delete(ArchiveItem item);
    void Rename(ArchiveItem item, string newName);
    /// <summary>Adds an entry, replacing one of the same name. open null: a folder. source: named when reading it fails.</summary>
    void Write(string name, DateTimeOffset time, Func<Stream>? open, string source);
    /// <summary>Writes the staged changes. A source that cannot be read is reported and left out.</summary>
    void Commit(Action<string, Exception> sourceFailed, Func<bool> stopping);
}

/// <summary>A zip in Update mode (created if missing), with a case-insensitive index of its entries.</summary>
internal sealed class ZipHandle : IArchiveHandle
{
    private readonly ZipArchive _za;
    private readonly Dictionary<string, (ArchiveItem Item, ZipArchiveEntry Entry)> _index = new(StringComparer.OrdinalIgnoreCase);
    private int _next;

    public ZipHandle(string path)
    {
        _za = new ZipArchive(new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None), ZipArchiveMode.Update);
        foreach (var e in _za.Entries)
        {
            var item = ZipReader.Item(e, _next++);
            _index[KeyOf(item)] = (item, e);
        }
    }

    public bool Staged => false;

    // A file "x" and a folder "x/" are two entries.
    private static string KeyOf(ArchiveItem item) => item.IsFolder ? item.Name + "/" : item.Name;

    public ArchiveItem? Find(string name) =>
        _index.TryGetValue(name, out var f) ? f.Item : _index.TryGetValue(name + "/", out var d) ? d.Item : null;

    public IEnumerable<ArchiveItem> Under(string inner)
    {
        var prefix = inner + "/";
        return _index.Where(kv => kv.Key.Equals(inner, StringComparison.OrdinalIgnoreCase) || kv.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            .Select(kv => kv.Value.Item).OrderBy(i => i.Index).ToList();
    }

    public bool IsFolder(string inner) =>
        inner.Length == 0 || _index.Keys.Any(k => k.StartsWith(inner + "/", StringComparison.OrdinalIgnoreCase));

    /// <summary>An entry's content, buffered: ZipArchive in Update mode does not stream one entry into another.</summary>
    public Stream Open(ArchiveItem item)
    {
        var ms = new MemoryStream();
        using (var s = _index[KeyOf(item)].Entry.Open()) s.CopyTo(ms);
        ms.Position = 0;
        return ms;
    }

    public void Delete(ArchiveItem item)
    {
        if (_index.Remove(KeyOf(item), out var e)) e.Entry.Delete();
    }

    public void Rename(ArchiveItem item, string newName)
    {
        var content = item.IsFolder ? null : Open(item);
        Delete(item);
        Write(newName, item.Time ?? DateTimeOffset.Now, content is null ? null : () => content, item.Name);
    }

    public void Write(string name, DateTimeOffset time, Func<Stream>? open, string source)
    {
        // Opened before an entry of the same name is replaced: it may be the one that is read.
        using var input = open?.Invoke();
        var key = open is null ? name + "/" : name;
        if (_index.Remove(key, out var old)) old.Entry.Delete();
        var e = _za.CreateEntry(key, CompressionLevel.Optimal);
        try { e.LastWriteTime = time; } catch { /* outside the zip date range (1980-2107) */ }
        long size = 0;
        if (input is not null)
        {
            using var output = e.Open();
            input.CopyTo(output);
            size = output.Length;
        }
        _index[key] = (new ArchiveItem(_next++, name, open is null ? ArchiveItemKind.Folder : ArchiveItemKind.File, size, time), e);
    }

    public void Commit(Action<string, Exception> sourceFailed, Func<bool> stopping) { /* written when disposed */ }

    public void Dispose() => _za.Dispose();
}
