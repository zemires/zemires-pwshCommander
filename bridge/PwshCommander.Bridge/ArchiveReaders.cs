// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.IO.Compression;

namespace PwshCommander.Bridge;

/// <summary>Skipped: symbolic links, devices and hard links without their target: listed, but never read or written.</summary>
internal enum ArchiveItemKind { File, Folder, HardLink, Skipped }

/// <summary>
/// An entry of an archive. Index: its place among all entries. Name uses '/', without a leading "./" or a trailing
/// slash; it is the archive's word and may be hostile (see <see cref="ArchivePath.SafeJoin"/>). Size and Packed: -1
/// when the format does not say. LinkTarget: for a hard link, the name of the entry holding its content.
/// </summary>
internal sealed record ArchiveItem(int Index, string Name, ArchiveItemKind Kind, long Size, DateTimeOffset? Time,
    long Packed = -1, uint? Crc = null, bool Encrypted = false, string? LinkTarget = null)
{
    public bool IsFolder => Kind == ArchiveItemKind.Folder;
    public bool IsLink => Kind == ArchiveItemKind.HardLink;
    /// <summary>For a hard link: the entry that holds its content (set by <see cref="ArchiveIndex"/>).</summary>
    public ArchiveItem? Target { get; init; }
}

/// <summary>One pass over an archive's files, in archive order.</summary>
internal interface IArchiveWalk : IDisposable
{
    /// <summary>The Index of the entry reached, or -1 at the end.</summary>
    int Next();
    /// <summary>The content of the entry reached; valid until the next Next. Read at most once.</summary>
    Stream Open();
}

/// <summary>An archive opened for reading.</summary>
internal interface IArchiveReader : IDisposable
{
    /// <summary>Entries are cheap to read only in archive order: compressed tars, solid 7z and RAR.</summary>
    bool Sequential { get; }
    List<ArchiveItem> ReadItems();
    /// <summary>The content of one file. The reader must stay open while it is read.</summary>
    Stream Open(ArchiveItem item);
    IArchiveWalk Walk();
}

/// <summary>Opens archives by their content, and turns the libraries' errors into messages.</summary>
internal static class ArchiveReaders
{
    public const string PasswordMessage = "Password-protected archives are not supported yet";

    /// <summary>How often compressed content was decoded from its start: the tests check that unpacking is one pass.</summary>
    public static int Decodes;
    /// <summary>... and how often a tar was gone through.</summary>
    public static int TarPasses;

    public static IArchiveReader Open(string file, ArchiveFormat format)
    {
        try
        {
            return format.Kind switch
            {
                ArchiveKind.Zip => new ZipReader(file),
                ArchiveKind.SevenZip or ArchiveKind.Rar => SharpReaders.Open(file, format.Kind),
                _ when format.SingleFile => new SingleFileReader(file, format.Kind),
                _ => new TarFileReader(file, format.Kind),
            };
        }
        catch (Exception ex) when (Translate(ex) is { } better) { throw better; }
    }

    public static ArchiveFormat FormatOf(string file) =>
        ArchiveFormats.BySignature(file) ?? throw new InvalidOperationException("Not a supported archive: " + file);

    /// <summary>Whether entries can be added, replaced and removed: by format, and only under one of its own names.</summary>
    public static bool CanChange(string file, ArchiveFormat format) =>
        format.CanChange && ArchiveFormats.ByName(file)?.Kind == format.Kind;

    /// <summary>A clearer error for what SharpCompress throws, or null. By name: its types must not load for a zip.</summary>
    public static Exception? Translate(Exception ex) => ex.GetType().FullName switch
    {
        "SharpCompress.Common.CryptographicException" => new NotSupportedException(PasswordMessage, ex),
        "SharpCompress.Common.MultiVolumeExtractionException" or "SharpCompress.Common.MultipartStreamRequiredException" =>
            new NotSupportedException("Archives in several parts are not supported yet", ex),
        _ => null,
    };

    public static void CheckReadable(ArchiveItem item)
    {
        if (item.Encrypted) throw new NotSupportedException(PasswordMessage);
        if (item.Kind is ArchiveItemKind.Skipped) throw new NotSupportedException("A link or device has no content in the archive: " + item.Name);
        if (item.IsFolder) throw new InvalidOperationException("Not a file: " + item.Name);
    }

    /// <summary>
    /// Reads the wanted files in one pass, in archive order. The content of a hard link is its target's, visited right
    /// after the target (which need not be wanted itself).
    /// </summary>
    public static void ReadInOrder(IArchiveReader reader, IEnumerable<ArchiveItem> wanted, Action<ArchiveItem, Func<Stream>> visit, Func<bool> stop)
    {
        var files = new Dictionary<int, ArchiveItem>();
        var links = new Dictionary<int, List<ArchiveItem>>();
        foreach (var w in wanted)
        {
            if (w.Target is { } t)
            {
                if (!links.TryGetValue(t.Index, out var l)) links[t.Index] = l = new();
                l.Add(w);
            }
            else files[w.Index] = w;
        }
        var left = files.Keys.Union(links.Keys).Count();
        if (left == 0) return;
        using var walk = reader.Walk();
        while (left > 0 && !stop())
        {
            var i = walk.Next();
            if (i < 0) throw new InvalidDataException("The archive ends before all its files were read");
            var file = files.GetValueOrDefault(i);
            var of = links.GetValueOrDefault(i);
            if (file is null && of is null) continue;
            left--;
            if (of is null)
            {
                visit(file!, walk.Open);
                continue;
            }
            // Read several times: through a temporary copy.
            using var copy = TempCopy.Create();
            var filled = false;
            Stream Again()
            {
                if (!filled)
                {
                    using var s = walk.Open();
                    s.CopyTo(copy);
                    filled = true;
                }
                copy.Position = 0;
                return new KeepOpen(copy);
            }
            if (file is not null) visit(file, Again);
            foreach (var l in of)
            {
                if (stop()) return;
                visit(l, Again);
            }
        }
    }
}

/// <summary>Temporary files that disappear with their handle, so a crash leaves none behind.</summary>
internal static class TempCopy
{
    public static FileStream Create()
    {
        var dir = Path.Combine(Path.GetTempPath(), "pwshCommander", "copies");
        Directory.CreateDirectory(dir);
        return new FileStream(Path.Combine(dir, $"{Environment.ProcessId}-{Guid.NewGuid():N}"), FileMode.CreateNew, FileAccess.ReadWrite,
            FileShare.ReadWrite | FileShare.Delete, 1 << 16, FileOptions.DeleteOnClose);
    }
}

/// <summary>A stream whose readers may dispose it while its owner goes on using it.</summary>
internal sealed class KeepOpen(Stream inner) : Stream
{
    public override bool CanRead => inner.CanRead;
    public override bool CanSeek => inner.CanSeek;
    public override bool CanWrite => inner.CanWrite;
    public override long Length => inner.Length;
    public override long Position { get => inner.Position; set => inner.Position = value; }
    public override void Flush() => inner.Flush();
    public override int Read(byte[] buffer, int offset, int count) => inner.Read(buffer, offset, count);
    public override int Read(Span<byte> buffer) => inner.Read(buffer);
    public override long Seek(long offset, SeekOrigin origin) => inner.Seek(offset, origin);
    public override void SetLength(long value) => inner.SetLength(value);
    public override void Write(byte[] buffer, int offset, int count) => inner.Write(buffer, offset, count);
    public override void Write(ReadOnlySpan<byte> buffer) => inner.Write(buffer);
}

/// <summary>A stream that closes what it was read from when it is disposed.</summary>
internal sealed class OwningStream(Stream inner, IDisposable owner) : Stream
{
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => inner.Read(buffer, offset, count);
    public override int Read(Span<byte> buffer) => inner.Read(buffer);
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            inner.Dispose();
            owner.Dispose();
        }
        base.Dispose(disposing);
    }
}

/// <summary>Zip archives through System.IO.Compression.</summary>
internal sealed class ZipReader(string file) : IArchiveReader
{
    private readonly ZipArchive _za = Archive.OpenRead(file);

    public bool Sequential => false;

    public static ArchiveItem Item(ZipArchiveEntry e, int index)
    {
        var name = e.FullName.Replace('\\', '/');
        var folder = name.EndsWith('/');
        DateTimeOffset? time;
        try { time = e.LastWriteTime; } catch { time = null; }
        return new ArchiveItem(index, folder ? name[..^1] : name, folder ? ArchiveItemKind.Folder : ArchiveItemKind.File,
            e.Length, time, e.CompressedLength, e.Crc32, e.IsEncrypted);
    }

    public List<ArchiveItem> ReadItems() => _za.Entries.Select(Item).ToList();

    /// <summary>An entry's content with its checksum: ZipArchive itself checks it only in newer versions of .NET.</summary>
    internal static Stream Content(ZipArchiveEntry e) => new CrcStream(e.Open(), e.Crc32, e.FullName);

    public Stream Open(ArchiveItem item) => Content(_za.Entries[item.Index]);

    public IArchiveWalk Walk() => new Walker(_za);

    private sealed class Walker(ZipArchive za) : IArchiveWalk
    {
        private int _at = -1;
        public int Next() => ++_at < za.Entries.Count ? _at : -1;
        public Stream Open() => Content(za.Entries[_at]);
        public void Dispose() { }
    }

    public void Dispose() => _za.Dispose();
}
