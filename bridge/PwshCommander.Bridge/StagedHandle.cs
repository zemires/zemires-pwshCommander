// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Formats.Tar;
using System.IO.Compression;

namespace PwshCommander.Bridge;

/// <summary>
/// A tar archive being changed, or a new archive of any format but zip. The changes are only noted until
/// <see cref="Commit"/> writes the whole archive to a temporary file next to it and swaps the two, so a failed or
/// cancelled change leaves the archive as it was.
/// </summary>
internal sealed class StagedHandle : IArchiveHandle
{
    /// <summary>How many archives were written: the tests check that one command writes once.</summary>
    public static int Rewrites;

    /// <summary>An entry as it will be. Open: the content of an added file; null for entries of the archive and folders.</summary>
    private sealed record Node(ArchiveItem Item, bool Added, Func<Stream>? Open = null, string Source = "");

    private readonly string _file;
    private readonly ArchiveFormat _format;
    private readonly ArchiveIndex? _base;
    private readonly (long Length, DateTime Time)? _stamp;
    private readonly Dictionary<string, Node> _nodes = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>Folders and how many entries make them exist (themselves, and those below them).</summary>
    private readonly Dictionary<string, int> _folders = new(StringComparer.OrdinalIgnoreCase);
    private int _next;
    private bool _changed;

    public StagedHandle(string file, ArchiveFormat format)
    {
        _file = file;
        _format = format;
        _stamp = Stamp(file);
        if (_stamp is not { Length: > 0 }) return;
        _base = ArchiveCache.Index(file);
        foreach (var item in _base.Items) Put(new Node(item, false));
        _next = _base.Raw.Count;
    }

    private static (long, DateTime)? Stamp(string file) =>
        new FileInfo(file) is { Exists: true } f ? (f.Length, f.LastWriteTimeUtc) : null;

    public bool Staged => true;

    // ------------------------------------------------------------------ the entries as they will be

    private static IEnumerable<string> FoldersOf(ArchiveItem item)
    {
        for (var i = item.Name.IndexOf('/'); i >= 0; i = item.Name.IndexOf('/', i + 1)) yield return item.Name[..i];
        if (item.IsFolder) yield return item.Name;
    }

    private void Put(Node node)
    {
        Take(node.Item.Name);
        _nodes[node.Item.Name] = node;
        foreach (var f in FoldersOf(node.Item)) _folders[f] = _folders.GetValueOrDefault(f) + 1;
    }

    private Node? Take(string name)
    {
        if (!_nodes.Remove(name, out var node)) return null;
        foreach (var f in FoldersOf(node.Item))
            if (--_folders[f] == 0) _folders.Remove(f);
        return node;
    }

    public ArchiveItem? Find(string name) => _nodes.GetValueOrDefault(name)?.Item;

    public bool IsFolder(string inner) => inner.Length == 0 || _folders.ContainsKey(inner);

    public IEnumerable<ArchiveItem> Under(string inner)
    {
        var prefix = inner + "/";
        return _nodes.Values.Select(n => n.Item)
            .Where(i => inner.Length == 0 || i.Name.Equals(inner, StringComparison.OrdinalIgnoreCase) || i.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            .OrderBy(i => i.Index).ToList();
    }

    public void Delete(ArchiveItem item)
    {
        if (Take(item.Name) is not null) _changed = true;
    }

    public void Rename(ArchiveItem item, string newName)
    {
        if (Take(item.Name) is not { } node) return;
        Put(node with { Item = node.Item with { Name = newName } });
        _changed = true;
    }

    public void Write(string name, DateTimeOffset time, Func<Stream>? open, string source)
    {
        Put(new Node(new ArchiveItem(_next++, name, open is null ? ArchiveItemKind.Folder : ArchiveItemKind.File, 0, time), true, open, source));
        _changed = true;
    }

    // ------------------------------------------------------------------ writing

    /// <summary>A source could not be read after part of it was written: the archive is started again without it.</summary>
    private sealed class HalfwayException(Node node, Exception inner) : Exception(inner.Message, inner)
    {
        public Node Node { get; } = node;
    }

    public void Commit(Action<string, string, Exception> sourceFailed, Action<string, int, int>? progress, Func<bool> stopping)
    {
        if (!_changed) return;
        var added = _nodes.Values.Where(n => n.Added).OrderBy(n => n.Item.Index).ToList();
        if (_format.SingleFile && (added.Count != 1 || added[0].Open is null))
            throw new NotSupportedException("Use .tar.gz to pack several files");
        var asked = added.Count;
        var tmp = CreateTemp(out var output);
        try
        {
            for (var written = false; !written;)
            {
                try
                {
                    output.SetLength(0);
                    output.Position = 0;
                    WriteAll(output, added, sourceFailed, progress, stopping);
                    written = true;
                }
                catch (HalfwayException ex)
                {
                    added.Remove(ex.Node);
                    sourceFailed(ex.Node.Source, ex.Node.Item.Name, ex.InnerException!);
                }
            }
            output.Dispose();
            // Nothing could be read: no empty archive appears, and an existing one stays.
            if (added.Count == 0 && asked > 0 && _base is null) return;
            if (stopping()) return;
            if (!Nullable.Equals(Stamp(_file), _stamp))
                throw new IOException("The archive was changed by another program meanwhile: " + _file);
            Swap(tmp);
            Interlocked.Increment(ref Rewrites);
            _changed = false;
        }
        catch (OperationCanceledException) when (stopping()) { /* the archive stays as it was */ }
        catch (Exception ex) when (ArchiveReaders.Translate(ex) is { } better) { throw better; }
        finally
        {
            output.Dispose();
            try { File.Delete(tmp); } catch { /* moved, or in use by a virus scanner */ }
        }
    }

    /// <summary>name.tmp next to the archive (another name when that is somebody's file).</summary>
    private string CreateTemp(out FileStream stream)
    {
        for (var i = 0; ; i++)
        {
            var tmp = _file + (i == 0 ? "" : "." + i) + ".tmp";
            try
            {
                stream = new FileStream(tmp, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 1 << 16);
                return tmp;
            }
            catch (IOException) when (i < 100 && File.Exists(tmp)) { }
        }
    }

    private void Swap(string tmp)
    {
        if (_stamp is null)
        {
            File.Move(tmp, _file);
            return;
        }
        var motw = ArchivePath.ReadMotw(_file);
        // Replace keeps the archive's permissions, attributes and other streams; not every share can do it.
        try { File.Replace(tmp, _file, null); }
        catch (Exception ex) when (ex is IOException or PlatformNotSupportedException && File.Exists(tmp)) { File.Move(tmp, _file, overwrite: true); }
        if (motw is not null && ArchivePath.ReadMotw(_file) is null) ArchivePath.WriteMotw(_file, motw);
    }

    private void WriteAll(FileStream output, List<Node> added, Action<string, string, Exception> sourceFailed, Action<string, int, int>? progress, Func<bool> stopping)
    {
        var total = (_base?.Raw.Count ?? 0) + added.Count;
        var done = 0;
        void Step(string name)
        {
            if (stopping()) throw new OperationCanceledException();
            progress?.Invoke(name, done++, total);
        }
        // Adds each file; one that cannot even be opened is left out, one that fails later starts all over.
        void AddAll(Action<Node, SourceStream?> add)
        {
            foreach (var node in added.ToList())
            {
                Step(node.Item.Name);
                if (node.Open is null)
                {
                    add(node, null);
                    continue;
                }
                SourceStream content;
                try { content = new SourceStream(node.Open(), stopping); }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    added.Remove(node);
                    sourceFailed(node.Source, node.Item.Name, ex);
                    continue;
                }
                using (content)
                {
                    try { add(node, content); }
                    catch when (content.Error is not null) { throw new HalfwayException(node, content.Error); }
                }
            }
        }

        if (_format.Kind == ArchiveKind.SevenZip)
        {
            SharpReaders.WriteSevenZip(output, write => AddAll((n, content) => write(n.Item.Name, content, n.Item.Time!.Value)));
            return;
        }
        using var packed = Compress.Open(output, _format.Kind);
        if (_format.SingleFile)
        {
            AddAll((_, content) => content!.CopyTo(packed));
            return;
        }
        using var tar = new TarWriter(packed, TarEntryFormat.Pax, leaveOpen: true);
        if (_base is not null) CopyBase(tar, Step, stopping);
        AddAll((n, content) =>
        {
            var e = content is null
                ? new PaxTarEntry(TarEntryType.Directory, n.Item.Name + "/") { Mode = (UnixFileMode)0b111_101_101 }
                : new PaxTarEntry(TarEntryType.RegularFile, n.Item.Name) { Mode = (UnixFileMode)0b110_100_100, DataStream = content };
            e.ModificationTime = n.Item.Time!.Value;
            tar.WriteEntry(e);
        });
    }

    /// <summary>
    /// The archive's own entries, as they are: permissions, owners, times, links, and entries hidden behind a later one
    /// of the same name (or one that differs only in case). A hard link to a file that goes becomes that file.
    /// </summary>
    private void CopyBase(TarWriter tar, Action<string> step, Func<bool> stopping)
    {
        var kept = _nodes.Values.Where(n => !n.Added).ToDictionary(n => n.Item.Index, n => n.Item.Name);
        // What each entry of the archive becomes: its name, or null when it goes.
        string? NameOf(ArchiveItem raw)
        {
            if (kept.TryGetValue(raw.Index, out var name)) return name;
            // Not the one that counts: with the same name it follows the one that hides it, also to a new name.
            if (_base!.Find(raw.Name) is not { } shown || shown.Index == raw.Index) return null;
            return shown.Name != raw.Name ? raw.Name : kept.GetValueOrDefault(shown.Index);
        }
        // Files that go while a link to them stays; then where their content went.
        var orphans = _base!.Raw.Where(i => i.Target is not null && NameOf(i) is not null).Select(i => i.Target!)
            .Where(t => NameOf(t) is null).Select(t => t.Index).ToHashSet();
        var contents = new Dictionary<int, FileStream>();
        var heirs = new Dictionary<int, string>();

        using var source = new ForwardStream(Decompress.Open(ArchivePath.OpenFile(_file), _format.Kind), stopping);
        using var reader = new TarReader(source, leaveOpen: true);
        try
        {
            var index = 0;
            while (reader.GetNextEntry(copyData: false) is { } e)
            {
                if (e.EntryType == TarEntryType.GlobalExtendedAttributes)
                {
                    tar.WriteEntry(e);
                    continue;
                }
                if (index >= _base.Raw.Count) throw new InvalidDataException("The archive changed while it was read: " + _file);
                var raw = _base.Raw[index++];
                step(raw.Name);
                var name = raw.Name.Length == 0 ? raw.Name : NameOf(raw);
                if (name is null)
                {
                    if (!orphans.Contains(raw.Index)) continue;
                    var copy = contents[raw.Index] = TempCopy.Create();
                    source.InEntry = true;
                    e.DataStream?.CopyTo(copy);
                    source.InEntry = false;
                    continue;
                }
                if (raw.Target is { } target && orphans.Contains(target.Index) && !heirs.ContainsKey(target.Index))
                {
                    heirs[target.Index] = name;
                    var content = contents[target.Index];
                    content.Position = 0;
                    var file = new PaxTarEntry(TarEntryType.RegularFile, name) { Mode = e.Mode, Uid = e.Uid, Gid = e.Gid, ModificationTime = e.ModificationTime, DataStream = new KeepOpen(content) };
                    if (e is PosixTarEntry p) (file.UserName, file.GroupName) = (p.UserName, p.GroupName);
                    tar.WriteEntry(file);
                    continue;
                }
                var link = raw.Target is { } t ? heirs.GetValueOrDefault(t.Index) ?? NameOf(t) : null;
                if (link is not null && link == raw.Target!.Name) link = null;
                // Old headers hold 100 bytes of ASCII.
                if (e.Format is TarEntryFormat.V7 or TarEntryFormat.Ustar && (name != raw.Name && !Fits(name) || link is not null && !Fits(link))) e = new PaxTarEntry(e);
                if (name != raw.Name) e.Name = name + (raw.IsFolder ? "/" : "");
                if (link is not null) e.LinkName = link;
                source.InEntry = true;
                tar.WriteEntry(e);
                source.InEntry = false;
            }
        }
        finally
        {
            foreach (var c in contents.Values) c.Dispose();
        }
    }

    private static bool Fits(string name) => name.Length < 99 && name.All(char.IsAscii);

    public void Dispose() { }
}

/// <summary>Compressing streams for the kinds that are written. Disposing one leaves the target open.</summary>
internal static class Compress
{
    public static Stream Open(Stream target, ArchiveKind kind) => kind switch
    {
        ArchiveKind.Gz or ArchiveKind.TarGz => new GZipStream(target, CompressionLevel.Optimal, leaveOpen: true),
        ArchiveKind.Bz2 or ArchiveKind.TarBz2 => SharpStreams.WriteBz2(target),
        ArchiveKind.Zst or ArchiveKind.TarZst => SharpStreams.WriteZst(target),
        ArchiveKind.Tar => new KeepOpen(target),
        _ => throw new NotSupportedException("Not written: " + kind),
    };
}

/// <summary>
/// A file to pack, with the length it had when it was opened: a log that grows meanwhile is packed up to there, one
/// that shrinks fails. Error: why reading it failed, to tell that from a failure of the archive.
/// </summary>
internal sealed class SourceStream : Stream
{
    private readonly Stream _inner;
    private readonly Func<bool> _stopping;
    private long _at;

    public SourceStream(Stream inner, Func<bool> stopping)
    {
        _stopping = stopping;
        // Content of another archive does not say how long it is, and a tar header comes first.
        if (!inner.CanSeek)
        {
            var copy = TempCopy.Create();
            try
            {
                using (inner) inner.CopyTo(copy);
                copy.Position = 0;
            }
            catch
            {
                copy.Dispose();
                throw;
            }
            inner = copy;
        }
        _inner = inner;
        Length = inner.Length;
    }

    public Exception? Error { get; private set; }
    public override long Length { get; }
    public override long Position { get => _at; set => Seek(value, SeekOrigin.Begin); }
    public override bool CanRead => true;
    public override bool CanSeek => true;
    public override bool CanWrite => false;

    public override int Read(Span<byte> buffer)
    {
        if (_stopping()) throw new OperationCanceledException();
        buffer = buffer[..(int)Math.Min(buffer.Length, Length - _at)];
        if (buffer.Length == 0) return 0;
        try
        {
            var n = _inner.Read(buffer);
            if (n == 0) throw new IOException("The file became shorter while it was packed");
            _at += n;
            return n;
        }
        catch (Exception ex)
        {
            Error = ex;
            throw;
        }
    }

    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
    public override long Seek(long offset, SeekOrigin origin) =>
        _at = _inner.Seek(origin switch { SeekOrigin.Current => _at + offset, SeekOrigin.End => Length + offset, _ => offset }, SeekOrigin.Begin);
    public override void Flush() { }
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    protected override void Dispose(bool disposing)
    {
        if (disposing) _inner.Dispose();
        base.Dispose(disposing);
    }
}

/// <summary>
/// Decompressed content that claims to be seekable: the tar classes copy an entry from a stream they cannot seek only
/// through memory, or not at all. They skip an entry's content and come back when it is wanted, so seeking only notes
/// the place; reading then goes there, which must be forwards.
/// </summary>
internal sealed class ForwardStream(Stream inner, Func<bool> stopping) : Stream
{
    private long _read;

    /// <summary>The content of an entry is being copied: a damaged archive that ends there must not pass for a whole one.</summary>
    public bool InEntry { get; set; }

    public override bool CanRead => true;
    public override bool CanSeek => true;
    public override bool CanWrite => false;
    public override long Length => long.MaxValue;
    public override long Position { get; set; }

    public override int Read(Span<byte> buffer)
    {
        if (stopping()) throw new OperationCanceledException();
        if (buffer.Length == 0) return 0;
        if (Position < _read) throw new NotSupportedException("Only forwards");
        if (Position > _read)
        {
            var skip = new byte[Math.Min(1 << 16, Position - _read)];
            while (_read < Position)
            {
                if (stopping()) throw new OperationCanceledException();
                var k = inner.Read(skip.AsSpan(0, (int)Math.Min(skip.Length, Position - _read)));
                if (k == 0) throw new EndOfStreamException("The archive is damaged: it ends too early");
                _read += k;
            }
        }
        var n = inner.Read(buffer);
        if (n == 0 && InEntry) throw new EndOfStreamException("The archive is damaged: it ends inside a file");
        Position = _read += n;
        return n;
    }

    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
    public override long Seek(long offset, SeekOrigin origin) =>
        Position = origin switch { SeekOrigin.Current => Position + offset, SeekOrigin.Begin => offset, _ => throw new NotSupportedException() };
    public override void Flush() { }
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    protected override void Dispose(bool disposing)
    {
        if (disposing) inner.Dispose();
        base.Dispose(disposing);
    }
}
