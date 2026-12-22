// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using SharpCompress.Archives;
using SharpCompress.Archives.Rar;
using SharpCompress.Archives.SevenZip;
using SharpCompress.Writers.SevenZip;
using SharpCompress.Common;
using SharpCompress.Readers;

namespace PwshCommander.Bridge;

/// <summary>7z and RAR archives through SharpCompress.</summary>
internal static class SharpReaders
{
    /// <summary>Writes a 7z: body gets a function that adds a file (its content) or a folder (null).</summary>
    public static void WriteSevenZip(Stream output, Action<Action<string, Stream?, DateTimeOffset>> body)
    {
        using var writer = new SevenZipWriter(output, new SevenZipWriterOptions { LeaveStreamOpen = true });
        body((name, content, time) =>
        {
            if (content is null) writer.WriteDirectory(name, time.UtcDateTime);
            else writer.Write(name, content, time.UtcDateTime);
        });
    }

    public static IArchiveReader Open(string file, ArchiveKind kind)
    {
        var fs = ArchivePath.OpenFile(file);
        try
        {
            var options = new ReaderOptions { LeaveStreamOpen = false };
            return new Reader(fs, kind == ArchiveKind.SevenZip ? SevenZipArchive.OpenArchive(fs, options) : RarArchive.OpenArchive(fs, options), kind);
        }
        catch
        {
            fs.Dispose();
            throw;
        }
    }

    private sealed class Reader : IArchiveReader
    {
        private readonly FileStream _file;
        private readonly IArchive _archive;
        private readonly ArchiveKind _kind;
        private readonly List<IArchiveEntry> _entries;

        public Reader(FileStream file, IArchive archive, ArchiveKind kind)
        {
            _file = file;
            _archive = archive;
            _kind = kind;
            _entries = archive.Entries.ToList();
            Sequential = archive.IsSolid;
        }

        public bool Sequential { get; }

        public List<ArchiveItem> ReadItems() => _entries.Select(Item).ToList();

        private ArchiveItem Item(IArchiveEntry e, int index)
        {
            var kind = e.IsDirectory ? ArchiveItemKind.Folder : IsLink(e) ? ArchiveItemKind.Skipped : ArchiveItemKind.File;
            return new ArchiveItem(index, (e.Key ?? "").Replace('\\', '/').TrimEnd('/'), kind, kind == ArchiveItemKind.File ? e.Size : 0,
                e.LastModifiedTime is { } t ? new DateTimeOffset(t.ToLocalTime()) : null,
                // In a solid archive the entries share their compressed data.
                Sequential ? -1 : e.CompressedSize, e.Crc is > 0 and <= uint.MaxValue ? (uint)e.Crc : null, e.IsEncrypted);
        }

        private bool IsLink(IArchiveEntry e) =>
            !string.IsNullOrEmpty(e.LinkTarget)
            // 7z made on Unix: the file mode is in the upper half of the attributes (0x8000 says so).
            || _kind == ArchiveKind.SevenZip && e.Attrib is { } a && (a & 0x8000) != 0 && ((uint)a >> 16 & 0xF000) == 0xA000;

        public Stream Open(ArchiveItem item)
        {
            if (Sequential) Interlocked.Increment(ref ArchiveReaders.Decodes);
            return Checked(item.Index, _entries[item.Index].OpenEntryStream());
        }

        /// <summary>A 7z's content with its checksum (SharpCompress checks a RAR's itself).</summary>
        private Stream Checked(int index, Stream content) =>
            _kind == ArchiveKind.SevenZip && Item(_entries[index], index).Crc is { } crc ? new CrcStream(content, crc, _entries[index].Key ?? "") : content;

        public IArchiveWalk Walk() => Sequential ? new SolidWalk(this) : new EntryWalk(this);

        /// <summary>Not solid: each entry on its own.</summary>
        private sealed class EntryWalk(Reader owner) : IArchiveWalk
        {
            private int _at = -1;
            public int Next() => ++_at < owner._entries.Count ? _at : -1;
            public Stream Open() => owner.Checked(_at, owner._entries[_at].OpenEntryStream());
            public void Dispose() { }
        }

        /// <summary>Solid: one decoder for all files. Its reader may leave out folders and reorder, so entries are matched by name.</summary>
        private sealed class SolidWalk : IArchiveWalk
        {
            private readonly Reader _owner;
            private readonly IReader _reader;
            private int _at;
            private readonly Dictionary<string, Queue<int>> _places = new(StringComparer.Ordinal);

            public SolidWalk(Reader owner)
            {
                _owner = owner;
                Interlocked.Increment(ref ArchiveReaders.Decodes);
                for (var i = 0; i < owner._entries.Count; i++)
                {
                    var key = owner._entries[i].Key ?? "";
                    if (!_places.TryGetValue(key, out var q)) _places[key] = q = new();
                    q.Enqueue(i);
                }
                _reader = owner._archive.ExtractAllEntries();
            }

            public int Next()
            {
                while (_reader.MoveToNextEntry())
                    if (_places.TryGetValue(_reader.Entry.Key ?? "", out var q) && q.TryDequeue(out var i)) return _at = i;
                return -1;
            }

            public Stream Open() => _owner.Checked(_at, _reader.OpenEntryStream());

            public void Dispose() => (_reader as IDisposable)?.Dispose();
        }

        public void Dispose()
        {
            _archive.Dispose();
            _file.Dispose();
        }
    }
}
