// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Buffers.Binary;
using Microsoft.Win32.SafeHandles;

namespace PwshCommander.Bridge;

/// <summary>
/// Finds the largest JPEG preview a camera raw file carries (#166), without decoding anything: Fujifilm RAF,
/// the TIFF family (DNG, NEF, CR2, ARW, ORF, RW2, PEF…), Canon CR3 (ISO BMFF) and CRW (CIFF). Raw files come
/// from anywhere, so every offset and length is checked against the file (or its parent box) before use, walks
/// are bounded (IFDs, entries, depth, visited offsets) and a candidate must be a baseline or progressive JPEG
/// (which also leaves out the lossless JPEG some formats store their raw data in) of at most 64 MiB.
/// </summary>
public static class RawPreview
{
    public const long MaxJpeg = 64L * 1024 * 1024;
    private const int MaxIfds = 64;
    private const int MaxEntries = 4096;
    private const int MaxDepth = 8;

    /// <summary>Where a preview is: its bytes in the file, its size, and the raw's own orientation (EXIF 1–8, 0 unknown).</summary>
    public sealed record Found(string Container, long Offset, long Length, int Width, int Height, int Orientation, bool OwnOrientation);

    /// <summary>A file's best preview, or null when it has none this reader knows (X3F, a broken file).</summary>
    public static Found? Find(string path)
    {
        using var h = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        return Find(new Source(h));
    }

    internal static Found? Find(Source s)
    {
        if (s.Length < 16) return null;
        var head = s.Bytes(0, 16);
        var scan = new Scan(s);
        Action<Scan> walk;
        string container;
        if (head.AsSpan(0, 15).SequenceEqual("FUJIFILMCCD-RAW"u8)) (container, walk) = ("RAF", Raf);
        else if (head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p') (container, walk) = ("CR3", sc => Bmff(sc, 0, s.Length, 0));
        else if (head[0] == 'I' && head[1] == 'I' && head.AsSpan(6, 8).SequenceEqual("HEAPCCDR"u8)) (container, walk) = ("CRW", Crw);
        else if (TiffReader.IsHeader(head)) (container, walk) = ("TIFF", sc => sc.Tiff(0, s.Length, true));
        else return null;
        // A broken or truncated file stops the walk; what was found before still counts.
        try { walk(scan); }
        catch (InvalidDataException) { }
        var best = scan.Best;
        return best is null ? null : new Found(container, best.Offset, best.Length, best.Width, best.Height, scan.Orientation, best.OwnOrientation);
    }

    /// <summary>Fujifilm: a big-endian JPEG offset at 84 and its length at 88; the raw's EXIF is in that JPEG.</summary>
    private static void Raf(Scan scan)
    {
        var s = scan.Src;
        if (s.Length < 92) return;
        var b = s.Bytes(84, 8);
        scan.Candidate(BinaryPrimitives.ReadUInt32BigEndian(b), BinaryPrimitives.ReadUInt32BigEndian(b.AsSpan(4)));
    }

    /// <summary>
    /// ISO BMFF (CR3): boxes within [start, end). Canon's PRVW (about 1620 px) sits in a top-level `uuid` box,
    /// THMB (160 px) in `moov`'s; CMT1 is a TIFF holding IFD0 (the orientation). A uuid box's children start after
    /// its 16-byte id, sometimes after 8 more bytes.
    /// </summary>
    private static void Bmff(Scan scan, long start, long end, int depth)
    {
        if (depth > MaxDepth) return;
        var s = scan.Src;
        var pos = start;
        for (var n = 0; pos + 8 <= end && n < MaxEntries; n++)
        {
            var b = s.Bytes(pos, 8);
            long size = BinaryPrimitives.ReadUInt32BigEndian(b);
            var type = System.Text.Encoding.ASCII.GetString(b, 4, 4);
            var header = 8L;
            if (size == 1)
            {
                if (pos + 16 > end) return;
                size = (long)BinaryPrimitives.ReadUInt64BigEndian(s.Bytes(pos + 8, 8));
                header = 16;
            }
            else if (size == 0) size = end - pos;
            if (size < header || size > end - pos) return;
            var body = pos + header;
            var boxEnd = pos + size;
            switch (type)
            {
                case "moov":
                    Bmff(scan, body, boxEnd, depth + 1);
                    break;
                case "uuid" when boxEnd - body > 16:
                    // Children at +16, else at +24 (the PRVW box).
                    if (ValidBox(s, body + 16, boxEnd)) Bmff(scan, body + 16, boxEnd, depth + 1);
                    else if (ValidBox(s, body + 24, boxEnd)) Bmff(scan, body + 24, boxEnd, depth + 1);
                    break;
                case "PRVW" or "THMB":
                    // A few header fields, then the JPEG to the box's end.
                    var at = FindSoi(s, body, Math.Min(boxEnd, body + 64));
                    if (at >= 0) scan.Candidate(at, boxEnd - at);
                    break;
                case "CMT1":
                    scan.Tiff(body, boxEnd, true);
                    break;
            }
            pos = boxEnd;
        }
    }

    private static bool ValidBox(Source s, long pos, long end)
    {
        if (pos + 8 > end) return false;
        var b = s.Bytes(pos, 8);
        long size = BinaryPrimitives.ReadUInt32BigEndian(b);
        if (size < 8 || size > end - pos) return false;
        for (var i = 4; i < 8; i++) if (b[i] < 0x20 || b[i] > 0x7E) return false;
        return true;
    }

    private static long FindSoi(Source s, long from, long to)
    {
        if (to - from < 3) return -1;
        var b = s.Bytes(from, (int)(to - from));
        for (var i = 0; i + 2 < b.Length; i++) if (b[i] == 0xFF && b[i + 1] == 0xD8 && b[i + 2] == 0xFF) return from + i;
        return -1;
    }

    /// <summary>
    /// Canon CRW (CIFF): "II", the header's length, "HEAPCCDR"; a heap's last 4 bytes give its table: a count,
    /// then 10-byte entries (tag, size, offset in the heap). Tag 0x2007 is the JPEG; 0x28xx/0x30xx are sub-heaps.
    /// </summary>
    private static void Crw(Scan scan)
    {
        var s = scan.Src;
        long header = BinaryPrimitives.ReadUInt32LittleEndian(s.Bytes(2, 4));
        if (header < 14 || header >= s.Length) return;
        Heap(scan, header, s.Length, 0, new HashSet<long>());
    }

    private static void Heap(Scan scan, long start, long end, int depth, HashSet<long> seen)
    {
        if (depth > MaxDepth || end - start < 6 || !seen.Add(start)) return;
        var s = scan.Src;
        long table = start + BinaryPrimitives.ReadUInt32LittleEndian(s.Bytes(end - 4, 4));
        if (table < start || table + 2 > end - 4) return;
        int count = BinaryPrimitives.ReadUInt16LittleEndian(s.Bytes(table, 2));
        if (count > MaxEntries || table + 2 + count * 10L > end - 4) return;
        var entries = s.Bytes(table + 2, count * 10);
        for (var i = 0; i < count; i++)
        {
            var e = entries.AsSpan(i * 10, 10);
            int tag = BinaryPrimitives.ReadUInt16LittleEndian(e);
            long size = BinaryPrimitives.ReadUInt32LittleEndian(e[2..]);
            long off = start + BinaryPrimitives.ReadUInt32LittleEndian(e[6..]);
            // Data kept in the entry itself (bits 14–15) has no offset.
            if ((tag & 0xC000) != 0 || off < start || size > table - off) continue;
            if ((tag & 0x3FFF) == 0x2007) scan.Candidate(off, size);
            else if ((tag & 0x3800) is 0x2800 or 0x3000) Heap(scan, off, off + size, depth + 1, seen);
        }
    }

    /// <summary>Collects candidates and keeps the largest (by pixels, then bytes).</summary>
    internal sealed class Scan(Source src)
    {
        public Source Src { get; } = src;
        public Candidate? Best { get; private set; }
        /// <summary>IFD0's orientation (tag 274), 0 when none.</summary>
        public int Orientation { get; private set; }
        private int _ifds;

        public void Candidate(long offset, long length)
        {
            if (offset < 0 || length < 4 || length > MaxJpeg || offset > Src.Length - length) return;
            var jpeg = Jpeg.Read(Src, offset, length);
            if (jpeg is null) return;
            var c = new Candidate(offset, length, jpeg.Value.Width, jpeg.Value.Height, jpeg.Value.HasOrientation);
            if (Best is null || c.Pixels > Best.Pixels || (c.Pixels == Best.Pixels && c.Length > Best.Length)) Best = c;
        }

        /// <summary>A TIFF within [start, end): its IFD chain, SubIFDs (330) and EXIF IFD (34665).</summary>
        public void Tiff(long start, long end, bool ifd0Orientation)
        {
            if (end - start < 8) return;
            var hdr = Src.Bytes(start, 8);
            if (!TiffReader.IsHeader(hdr)) return;
            var t = new TiffReader(Src, start, end, hdr[0] == 'M');
            var seen = new HashSet<long>();
            var first = true;
            for (long ifd = t.U32(start + 4); ifd != 0 && _ifds < MaxIfds; first = false)
            {
                var next = Ifd(t, ifd, 0, seen, first && ifd0Orientation);
                if (next is null) break;
                ifd = next.Value;
            }
        }

        /// <summary>One IFD (offset from the TIFF's start); returns the next IFD's offset, null to stop.</summary>
        private long? Ifd(TiffReader t, long rel, int depth, HashSet<long> seen, bool ifd0)
        {
            if (depth > MaxDepth || ++_ifds > MaxIfds || !seen.Add(rel)) return null;
            var at = t.Start + rel;
            if (rel < 8 || at + 2 > t.End) return null;
            int count = t.U16(at);
            if (count == 0 || count > MaxEntries || at + 2 + count * 12L + 4 > t.End) return null;
            long jpegOff = -1, jpegLen = -1, rw2Off = -1, rw2Len = -1;
            int compression = 0, photometric = 0;
            long[]? strips = null, stripLens = null;
            var subs = new List<long>();
            for (var i = 0; i < count; i++)
            {
                var e = at + 2 + i * 12L;
                int tag = t.U16(e);
                switch (tag)
                {
                    case 513: jpegOff = t.Scalar(e); break;
                    case 514: jpegLen = t.Scalar(e); break;
                    case 259: compression = (int)t.Scalar(e); break;
                    case 262: photometric = (int)t.Scalar(e); break;
                    case 273: strips = t.Values(e); break;
                    case 279: stripLens = t.Values(e); break;
                    case 274 when ifd0: Orientation = (int)t.Scalar(e); break;
                    case 330: subs.AddRange(t.Values(e) ?? []); break;
                    case 34665: subs.Add(t.Scalar(e)); break;
                    // Panasonic RW2's JpgFromRaw: the JPEG is the tag's value.
                    case 46: (rw2Off, rw2Len) = t.Blob(e); break;
                }
            }
            if (jpegOff > 0 && jpegLen > 0) Candidate(t.Start + jpegOff, jpegLen);
            if (rw2Off > 0) Candidate(rw2Off, rw2Len);
            // Strips of a JPEG-compressed preview (not CFA or linear raw data); contiguous ones are one JPEG.
            if (compression is 6 or 7 && photometric is not (32803 or 34892) && strips is { Length: > 0 } && stripLens?.Length == strips.Length)
            {
                var contiguous = true;
                for (var i = 1; i < strips.Length && contiguous; i++) contiguous = strips[i] == strips[i - 1] + stripLens[i - 1];
                if (contiguous) Candidate(t.Start + strips[0], stripLens.Sum());
            }
            foreach (var sub in subs) Ifd(t, sub, depth + 1, seen, false);
            return t.U32(at + 2 + count * 12L);
        }
    }

    internal sealed record Candidate(long Offset, long Length, int Width, int Height, bool OwnOrientation)
    {
        public long Pixels => (long)Width * Height;
    }

    /// <summary>A file read at offsets, every range checked against its length.</summary>
    internal sealed class Source
    {
        private readonly SafeFileHandle? _h;
        private readonly byte[]? _data;
        public long Length { get; }

        public Source(SafeFileHandle h) { _h = h; Length = RandomAccess.GetLength(h); }
        public Source(byte[] data) { _data = data; Length = data.Length; }

        public byte[] Bytes(long offset, int count)
        {
            if (offset < 0 || count < 0 || offset > Length - count) throw new InvalidDataException("Out of the file");
            if (_data is not null) return _data.AsSpan((int)offset, count).ToArray();
            var b = new byte[count];
            var read = 0;
            while (read < count)
            {
                var n = RandomAccess.Read(_h!, b.AsSpan(read), offset + read);
                if (n <= 0) throw new InvalidDataException("Out of the file");
                read += n;
            }
            return b;
        }
    }
}

/// <summary>TIFF values within a bounded range (a whole file, or a box of one).</summary>
internal sealed class TiffReader(RawPreview.Source s, long start, long end, bool bigEndian)
{
    public long Start { get; } = start;
    public long End { get; } = end;
    public RawPreview.Source Src => s;
    public bool BigEndian => bigEndian;

    /// <summary>II or MM with 42, or the TIFF-like raws: Panasonic RW2 (0x55), Olympus ORF ("RO"/"RS").</summary>
    public static bool IsHeader(byte[] b) =>
        b.Length >= 4 && ((b[0] == 'I' && b[1] == 'I' && (BinaryPrimitives.ReadUInt16LittleEndian(b.AsSpan(2)) is 42 or 0x55 or 0x4F52 or 0x5352))
            || (b[0] == 'M' && b[1] == 'M' && BinaryPrimitives.ReadUInt16BigEndian(b.AsSpan(2)) == 42));

    public int U16(long at)
    {
        if (at < Start || at + 2 > End) throw new InvalidDataException("Out of the TIFF");
        var b = s.Bytes(at, 2);
        return bigEndian ? BinaryPrimitives.ReadUInt16BigEndian(b) : BinaryPrimitives.ReadUInt16LittleEndian(b);
    }

    public long U32(long at)
    {
        if (at < Start || at + 4 > End) throw new InvalidDataException("Out of the TIFF");
        var b = s.Bytes(at, 4);
        return bigEndian ? BinaryPrimitives.ReadUInt32BigEndian(b) : BinaryPrimitives.ReadUInt32LittleEndian(b);
    }

    private static int Size(int type) => type switch { 1 or 2 or 6 or 7 => 1, 3 or 8 => 2, 4 or 9 or 13 => 4, _ => 0 };

    /// <summary>An entry's first value (SHORT, LONG or IFD).</summary>
    public long Scalar(long entry) => Values(entry) is { Length: > 0 } v ? v[0] : 0;

    /// <summary>An entry's values as numbers (SHORT, LONG, IFD; at most MaxEntries), null for other types.</summary>
    public long[]? Values(long entry)
    {
        int type = U16(entry + 2);
        long count = U32(entry + 4);
        var size = type switch { 3 => 2, 4 or 13 => 4, _ => 0 };
        if (size == 0 || count == 0 || count > 4096) return null;
        var at = size * count <= 4 ? entry + 8 : Start + U32(entry + 8);
        if (at < Start || at + size * count > End) return null;
        var v = new long[count];
        for (var i = 0; i < count; i++) v[i] = size == 2 ? U16(at + i * 2) : U32(at + i * 4);
        return v;
    }

    /// <summary>An entry's bytes (absolute offset and length) when they lie outside the entry; (-1, -1) otherwise.</summary>
    public (long, long) Blob(long entry)
    {
        var size = Size(U16(entry + 2));
        long len = size * U32(entry + 4);
        if (size == 0 || len <= 4) return (-1, -1);
        var at = Start + U32(entry + 8);
        return at >= Start && len <= End - at ? (at, len) : (-1, -1);
    }
}

/// <summary>The few JPEG facts a preview needs: its frame size and whether it carries an EXIF orientation.</summary>
internal static class Jpeg
{
    /// <summary>
    /// Null unless the bytes at offset are a baseline or progressive JPEG (SOF0–2), whose frame header lies in the
    /// first 1 MiB; lossless (SOF3) and others are left out.
    /// </summary>
    public static (int Width, int Height, bool HasOrientation)? Read(RawPreview.Source s, long offset, long length)
    {
        var scan = (int)Math.Min(length, 1024 * 1024);
        var b = s.Bytes(offset, scan);
        if (b.Length < 4 || b[0] != 0xFF || b[1] != 0xD8) return null;
        var hasOrientation = false;
        var i = 2;
        while (i + 4 <= b.Length)
        {
            if (b[i] != 0xFF) return null;
            var m = b[i + 1];
            if (m == 0xFF) { i++; continue; }
            int len = (b[i + 2] << 8) | b[i + 3];
            if (len < 2 || i + 2 + len > b.Length) return null;
            if (m == 0xE1 && len > 16 && b.AsSpan(i + 4, 6).SequenceEqual("Exif\0\0"u8))
                hasOrientation = ExifOrientation(b.AsSpan(i + 10, len - 8)) > 1;
            if (m is 0xC0 or 0xC1 or 0xC2)
            {
                if (len < 7) return null;
                int h = (b[i + 5] << 8) | b[i + 6], w = (b[i + 7] << 8) | b[i + 8];
                return w > 0 && h > 0 ? (w, h, hasOrientation) : null;
            }
            // Other frame types (lossless, hierarchical, arithmetic) or the scan before any frame: not a preview.
            if (m is >= 0xC3 and <= 0xCF and not 0xC4 and not 0xC8 and not 0xCC || m == 0xDA) return null;
            i += 2 + len;
        }
        return null;
    }

    /// <summary>The orientation in an EXIF block's IFD0 (a TIFF), 0 when none.</summary>
    internal static int ExifOrientation(ReadOnlySpan<byte> tiff)
    {
        try
        {
            var src = new RawPreview.Source(tiff.ToArray());
            var hdr = src.Bytes(0, 8);
            if (!TiffReader.IsHeader(hdr)) return 0;
            var t = new TiffReader(src, 0, src.Length, hdr[0] == 'M');
            var ifd = t.U32(4);
            int count = t.U16(ifd);
            for (var i = 0; i < Math.Min(count, 4096); i++)
            {
                var e = ifd + 2 + i * 12;
                if (t.U16(e) == 274) return (int)t.Scalar(e);
            }
        }
        catch (InvalidDataException) { }
        return 0;
    }
}
