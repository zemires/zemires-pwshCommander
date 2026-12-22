// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Formats.Tar;

namespace PwshCommander.Bridge;

/// <summary>
/// Tar archives, plain or compressed, through System.Formats.Tar (which keeps permissions, owners and links when
/// entries are copied to a new archive, see StagedHandle).
/// </summary>
internal sealed class TarFileReader(string file, ArchiveKind kind) : IArchiveReader
{
    public bool Sequential => kind != ArchiveKind.Tar;

    /// <summary>The tar's entries from the start; disposing the reader closes the file.</summary>
    public static TarReader OpenTar(string file, ArchiveKind kind)
    {
        Interlocked.Increment(ref ArchiveReaders.TarPasses);
        if (kind != ArchiveKind.Tar) Interlocked.Increment(ref ArchiveReaders.Decodes);
        return new TarReader(Decompress.Open(ArchivePath.OpenFile(file), kind), leaveOpen: false);
    }

    /// <summary>The next entry that is one (not metadata such as git archive's global header), or null.</summary>
    public static TarEntry? NextEntry(TarReader tar)
    {
        while (tar.GetNextEntry(copyData: false) is { } e)
            if (e.EntryType != TarEntryType.GlobalExtendedAttributes) return e;
        return null;
    }

    public static string CleanName(string name)
    {
        name = name.Replace('\\', '/');
        while (name.StartsWith("./", StringComparison.Ordinal)) name = name[2..].TrimStart('/');
        name = name.TrimEnd('/');
        return name == "." ? "" : name;
    }

    public static ArchiveItem Item(TarEntry e, int index)
    {
        var kind = e.EntryType switch
        {
            TarEntryType.RegularFile or TarEntryType.V7RegularFile or TarEntryType.ContiguousFile =>
                e.Name.EndsWith('/') ? ArchiveItemKind.Folder : ArchiveItemKind.File, // old tars mark folders so
            TarEntryType.Directory => ArchiveItemKind.Folder,
            TarEntryType.HardLink => ArchiveItemKind.HardLink,
            _ => ArchiveItemKind.Skipped,
        };
        return new ArchiveItem(index, CleanName(e.Name), kind, kind == ArchiveItemKind.File ? e.Length : 0, e.ModificationTime,
            LinkTarget: kind == ArchiveItemKind.HardLink ? CleanName(e.LinkName) : null);
    }

    public List<ArchiveItem> ReadItems()
    {
        var items = new List<ArchiveItem>();
        using var tar = OpenTar(file, kind);
        for (var i = 0; NextEntry(tar) is { } e; i++) items.Add(Item(e, i));
        return items;
    }

    public Stream Open(ArchiveItem item)
    {
        var walk = Walk();
        try
        {
            int i;
            while ((i = walk.Next()) >= 0)
                if (i == item.Index) return new OwningStream(walk.Open(), walk);
            throw new InvalidDataException("The entry is no longer in the archive: " + item.Name);
        }
        catch
        {
            walk.Dispose();
            throw;
        }
    }

    public IArchiveWalk Walk() => new Walker(OpenTar(file, kind));

    private sealed class Walker(TarReader tar) : IArchiveWalk
    {
        private int _at = -1;
        private TarEntry? _entry;

        public int Next()
        {
            _entry = NextEntry(tar);
            return _entry is null ? -1 : ++_at;
        }

        // An empty file has no data stream.
        public Stream Open() => _entry!.DataStream is { } s ? new KeepOpen(s) : new MemoryStream();

        public void Dispose() => tar.Dispose();
    }

    public void Dispose() { }
}

/// <summary>A gzip, bzip2, xz or zstd file: an archive with one entry, named like the file without its extension.</summary>
internal sealed class SingleFileReader(string file, ArchiveKind kind) : IArchiveReader
{
    public bool Sequential => true;

    // None of the formats states the size reliably (gzip's is modulo 4 GiB and of its last part only).
    public List<ArchiveItem> ReadItems() =>
        [new ArchiveItem(0, ArchiveFormats.BaseName(file), ArchiveItemKind.File, -1, File.GetLastWriteTimeUtc(file), new FileInfo(file).Length)];

    public Stream Open(ArchiveItem item)
    {
        Interlocked.Increment(ref ArchiveReaders.Decodes);
        return Decompress.Open(ArchivePath.OpenFile(file), kind);
    }

    public IArchiveWalk Walk() => new Walker(this);

    private sealed class Walker(SingleFileReader reader) : IArchiveWalk
    {
        private int _at = -1;
        public int Next() => ++_at == 0 ? 0 : -1;
        public Stream Open() => reader.Open(null!);
        public void Dispose() { }
    }

    public void Dispose() { }
}
