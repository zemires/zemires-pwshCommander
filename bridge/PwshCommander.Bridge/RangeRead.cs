// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.IO.Compression;

namespace PwshCommander.Bridge;

/// <summary>
/// Bytes at an offset of a file, for the viewer's hex mode (#164): <see cref="Lister.ReadRange"/> resolves the path,
/// this reads from a stream (seeking when it can, else reading forward and dropping what comes before) and from zip
/// entries, whose deflated streams cannot seek: the last one read stays open for a while, so scrolling forward
/// through a big entry continues where the last block ended instead of inflating it from the start each time.
/// </summary>
internal static class RangeRead
{
    /// <summary>The most bytes one request returns (the renderer asks for 64 KiB blocks).</summary>
    public const int MaxLength = 256 * 1024;

    /// <summary>Checks a request's offset and length.</summary>
    public static void Check(long offset, int length)
    {
        if (offset < 0) throw new ArgumentException("offset must not be negative");
        if (length < 0 || length > MaxLength) throw new ArgumentException($"length must be 0 to {MaxLength}");
    }

    /// <summary>The reply: the bytes as base64, where they start and the file's size.</summary>
    public static object Reply(string path, long size, long offset, byte[] buf, int read) =>
        new { path, size, offset, data = Convert.ToBase64String(buf, 0, read) };

    /// <summary>Reads up to length bytes at offset from s (positioned at its start).</summary>
    public static int FromStream(Stream s, long offset, byte[] buf, CancellationToken ct = default)
    {
        if (s.CanSeek) s.Seek(offset, SeekOrigin.Begin);
        else Skip(s, offset, ct);
        return s.ReadAtLeast(buf, buf.Length, throwOnEndOfStream: false);
    }

    /// <summary>Reads and drops count bytes of a stream that cannot seek.</summary>
    private static void Skip(Stream s, long count, CancellationToken ct)
    {
        if (count <= 0) return;
        var scratch = new byte[Math.Min(count, 1 << 20)];
        while (count > 0)
        {
            ct.ThrowIfCancellationRequested();
            var n = s.Read(scratch, 0, (int)Math.Min(scratch.Length, count));
            if (n == 0) return;
            count -= n;
        }
    }

    // The zip entry read last: its archive, its stream and how far that stream was read.
    private static readonly object ZipLock = new();
    private static ZipCursor? _zip;
    private static Timer? _zipTimer;
    /// <summary>How long an entry's stream stays open after its last read.</summary>
    private static readonly TimeSpan ZipIdle = TimeSpan.FromSeconds(20);

    private sealed class ZipCursor(string key, ZipArchive archive, Stream stream, long length) : IDisposable
    {
        public string Key { get; } = key;
        public Stream Stream { get; } = stream;
        public long Length { get; } = length;
        public long Position { get; set; }
        public void Dispose()
        {
            Stream.Dispose();
            archive.Dispose();
        }
    }

    /// <summary>How long a range waits for its file to be decoded (the app gives up after 30 s).</summary>
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(25);

    /// <summary>Bytes of a file in an archive (inner: its name there).</summary>
    public static object FromArchive(string file, string inner, long offset, int length)
    {
        var index = ArchiveCache.Index(file, Wait);
        var item = Archive.FileIn(index, inner);
        if (index.Format.Kind == ArchiveKind.Zip) return FromZip(file, inner, offset, length);
        using var s = ArchiveCache.Content(index, item, Wait);
        var buf = new byte[(int)Math.Clamp(s.Length - offset, 0, length)];
        return Reply(ArchivePath.Virtual(file, inner), s.Length, offset, buf, buf.Length == 0 ? 0 : FromStream(s, offset, buf));
    }

    /// <summary>Bytes of a zip entry (inner: its name inside the archive).</summary>
    private static object FromZip(string zip, string inner, long offset, int length)
    {
        var info = new FileInfo(zip);
        // The archive as it is now: a rewritten zip (other length or time) is opened again.
        var key = $"{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}|{inner}".ToLowerInvariant();
        lock (ZipLock)
        {
            var c = _zip;
            if (c is null || c.Key != key || (!c.Stream.CanSeek && offset < c.Position))
            {
                c?.Dispose();
                _zip = null;
                var za = Archive.OpenRead(zip);
                try
                {
                    var e = za.Entries.FirstOrDefault(x => string.Equals(x.FullName.Replace('\\', '/'), inner, StringComparison.OrdinalIgnoreCase))
                        ?? throw new InvalidOperationException("Not a file: " + ArchivePath.Virtual(zip, inner));
                    c = new ZipCursor(key, za, e.Open(), e.Length);
                }
                catch
                {
                    za.Dispose();
                    throw;
                }
            }
            var buf = new byte[(int)Math.Clamp(c.Length - offset, 0, length)];
            int read;
            if (buf.Length == 0)
            {
                _zip = c;
                return Reply(ArchivePath.Virtual(zip, inner), c.Length, offset, buf, 0);
            }
            try
            {
                if (c.Stream.CanSeek) c.Stream.Seek(offset, SeekOrigin.Begin);
                else Skip(c.Stream, offset - c.Position, default);
                read = c.Stream.ReadAtLeast(buf, buf.Length, throwOnEndOfStream: false);
                c.Position = offset + read;
            }
            catch
            {
                c.Dispose();
                throw;
            }
            _zip = c;
            _zipTimer ??= new Timer(_ => CloseZip());
            _zipTimer.Change(ZipIdle, Timeout.InfiniteTimeSpan);
            return Reply(ArchivePath.Virtual(zip, inner), c.Length, offset, buf, read);
        }
    }

    private static void CloseZip()
    {
        lock (ZipLock)
        {
            _zip?.Dispose();
            _zip = null;
        }
    }
}
