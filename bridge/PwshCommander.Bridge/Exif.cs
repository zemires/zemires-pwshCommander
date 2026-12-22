// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Buffers.Binary;
using System.Text;
using System.Windows.Media.Imaging;

namespace PwshCommander.Bridge;

/// <summary>
/// What the viewer's info panel shows about a photo (#167), as raw values; the renderer formats them
/// (src/renderer/src/lib/exif.ts). Every field is optional.
/// </summary>
public sealed class ExifInfo
{
    public string? Make { get; set; }
    /// <summary>EXIF Orientation (274), 1–8: the full decode of a raw turns by it (#167).</summary>
    public int? Orientation { get; set; }
    public string? Model { get; set; }
    public string? Lens { get; set; }
    public string? Software { get; set; }
    /// <summary>mm.</summary>
    public double? Focal { get; set; }
    public int? Focal35 { get; set; }
    public double? FNumber { get; set; }
    /// <summary>Exposure time as a fraction [numerator, denominator] of seconds.</summary>
    public long[]? Exposure { get; set; }
    public int? Iso { get; set; }
    /// <summary>EV.</summary>
    public double? Bias { get; set; }
    /// <summary>EXIF Flash: bit 0 fired, 0x20 no flash function.</summary>
    public int? Flash { get; set; }
    /// <summary>As EXIF writes it: "YYYY:MM:DD HH:MM:SS".</summary>
    public string? Date { get; set; }
    /// <summary>OffsetTimeOriginal, e.g. "+01:00".</summary>
    public string? Offset { get; set; }
    public int? Width { get; set; }
    public int? Height { get; set; }
    public double? Lat { get; set; }
    public double? Lon { get; set; }
    /// <summary>Fujifilm MakerNote FilmMode (0x1401).</summary>
    public int? FilmMode { get; set; }
    /// <summary>Fujifilm MakerNote Saturation (0x1003): also the monochrome simulations (Acros…).</summary>
    public int? Saturation { get; set; }
    /// <summary>EXIF ColorSpace (40961): 1 sRGB, 2 Adobe RGB (some cameras), 65535 uncalibrated.</summary>
    public int? ColorSpace { get; set; }
    /// <summary>EXIF Interoperability index: "R98" sRGB, "R03" Adobe RGB.</summary>
    public string? Interop { get; set; }

    // Not EXIF: the file itself (Media.Describe).

    public long? FileSize { get; set; }
    /// <summary>Last write, local time: "YYYY-MM-DD HH:MM:SS".</summary>
    public string? Modified { get; set; }
    /// <summary>The image's own size as the decoder sees it, upright (a raw's sensor image with the extension).</summary>
    public int? PixelWidth { get; set; }
    public int? PixelHeight { get; set; }
    /// <summary>WPF's name of the decoded pixel format: Bgr24, Rgba64, Gray8, Cmyk32, Indexed8…</summary>
    public string? PixelFormat { get; set; }
    /// <summary>Frames or pages, when more than one.</summary>
    public int? Frames { get; set; }
    /// <summary>The embedded ICC profile's description ("sRGB IEC61966-2.1", "Display P3").</summary>
    public string? ColorProfile { get; set; }
}

/// <summary>
/// Reads EXIF without decoding the image: JPEG (APP1), TIFF and the TIFF-based raws, Fujifilm RAF (its embedded
/// JPEG's EXIF) and Canon CR3 (CMT1–CMT4); other formats (HEIC, PNG, WebP…) through WIC's metadata reader.
/// Untrusted input: the same bounds as RawPreview (checked reads, bounded IFDs).
/// </summary>
public static class Exif
{
    public static ExifInfo Read(string path)
    {
        var info = new ExifInfo();
        try
        {
            using var h = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var s = new RawPreview.Source(h);
            if (Parse(s, info)) return info;
        }
        catch (InvalidDataException) { }
        Wic(path, info);
        return info;
    }

    /// <summary>The fields present, camelCase, as the protocol's ImageInfo (the pipe's JSON keeps names as they are).</summary>
    public static Dictionary<string, object> ToReply(ExifInfo info) =>
        typeof(ExifInfo).GetProperties()
            .Select(p => (Name: char.ToLowerInvariant(p.Name[0]) + p.Name[1..], Value: p.GetValue(info)))
            .Where(x => x.Value is not null)
            .ToDictionary(x => x.Name, x => x.Value!);

    /// <summary>The containers read here; false for others (WIC's turn).</summary>
    internal static bool Parse(RawPreview.Source s, ExifInfo info)
    {
        if (s.Length < 16) return false;
        var head = s.Bytes(0, 16);
        if (head[0] == 0xFF && head[1] == 0xD8) { Jpeg(s, 0, s.Length, info); return true; }
        if (head.AsSpan(0, 15).SequenceEqual("FUJIFILMCCD-RAW"u8))
        {
            if (s.Length < 92) return true;
            var b = s.Bytes(84, 8);
            long off = BinaryPrimitives.ReadUInt32BigEndian(b), len = BinaryPrimitives.ReadUInt32BigEndian(b.AsSpan(4));
            if (off > 0 && len > 0 && off <= s.Length - len) Jpeg(s, off, off + len, info);
            // Its dimensions are the embedded JPEG's (4000 × 3000 for a 100 MP sensor), not the photo's.
            info.Width = info.Height = null;
            return true;
        }
        if (head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p') { Bmff(s, 0, s.Length, info, 0); return true; }
        if (TiffReader.IsHeader(head)) { Tiff(s, 0, s.Length, info, TiffPart.Ifd0); return true; }
        return false;
    }

    /// <summary>A JPEG's APP1 "Exif" segment (a TIFF) within [start, end).</summary>
    private static void Jpeg(RawPreview.Source s, long start, long end, ExifInfo info)
    {
        var pos = start + 2;
        for (var n = 0; pos + 4 <= end && n < 64; n++)
        {
            var m = s.Bytes(pos, 4);
            if (m[0] != 0xFF) return;
            int len = (m[2] << 8) | m[3];
            if (m[1] is 0xDA or 0xD9 || len < 2 || pos + 2 + len > end) return;
            if (m[1] == 0xE1 && len > 16 && s.Bytes(pos + 4, 6).AsSpan().SequenceEqual("Exif\0\0"u8))
            {
                Tiff(s, pos + 10, pos + 2 + len, info, TiffPart.Ifd0);
                return;
            }
            pos += 2 + len;
        }
    }

    /// <summary>CR3: Canon's CMT1 (IFD0), CMT2 (EXIF IFD) and CMT4 (GPS IFD) are TIFFs of their own.</summary>
    private static void Bmff(RawPreview.Source s, long start, long end, ExifInfo info, int depth)
    {
        if (depth > 8) return;
        var pos = start;
        for (var n = 0; pos + 8 <= end && n < 4096; n++)
        {
            var b = s.Bytes(pos, 8);
            long size = BinaryPrimitives.ReadUInt32BigEndian(b);
            var type = Encoding.ASCII.GetString(b, 4, 4);
            if (size == 1 && pos + 16 <= end) size = (long)BinaryPrimitives.ReadUInt64BigEndian(s.Bytes(pos + 8, 8));
            else if (size == 0) size = end - pos;
            if (size < 8 || size > end - pos) return;
            var body = pos + 8;
            switch (type)
            {
                case "moov": Bmff(s, body, pos + size, info, depth + 1); break;
                case "uuid" when size > 24: Bmff(s, body + 16, pos + size, info, depth + 1); break;
                case "CMT1": Tiff(s, body, pos + size, info, TiffPart.Ifd0); break;
                case "CMT2": Tiff(s, body, pos + size, info, TiffPart.Exif); break;
                case "CMT4": Tiff(s, body, pos + size, info, TiffPart.Gps); break;
            }
            pos += size;
        }
    }

    private enum TiffPart { Ifd0, Exif, Gps }

    /// <summary>A TIFF within [start, end): its first IFD read as IFD0, the EXIF IFD or the GPS IFD.</summary>
    private static void Tiff(RawPreview.Source s, long start, long end, ExifInfo info, TiffPart part)
    {
        if (end - start < 8) return;
        var hdr = s.Bytes(start, 8);
        if (!TiffReader.IsHeader(hdr)) return;
        var t = new TiffReader(s, start, end, hdr[0] == 'M');
        var ifd = t.U32(start + 4);
        switch (part)
        {
            case TiffPart.Ifd0: Ifd0(t, ifd, info); break;
            case TiffPart.Exif: ExifIfd(t, ifd, info); break;
            case TiffPart.Gps: Gps(t, ifd, info); break;
        }
    }

    /// <summary>An IFD's entries (offset from the TIFF's start) by tag, at most 4096.</summary>
    private static Dictionary<int, long> Entries(TiffReader t, long rel)
    {
        var d = new Dictionary<int, long>();
        var at = t.Start + rel;
        if (rel < 8 || at + 2 > t.End) return d;
        int count = t.U16(at);
        if (count > 4096 || at + 2 + count * 12L > t.End) return d;
        for (var i = 0; i < count; i++)
        {
            var e = at + 2 + i * 12L;
            d.TryAdd(t.U16(e), e);
        }
        return d;
    }

    private static void Ifd0(TiffReader t, long rel, ExifInfo info)
    {
        var e = Entries(t, rel);
        info.Make ??= Ascii(t, e, 271);
        if (Int(t, e, 274) is >= 1 and <= 8 and var orientation) info.Orientation ??= orientation;
        info.Model ??= Ascii(t, e, 272);
        info.Software ??= Ascii(t, e, 305);
        info.Date ??= Ascii(t, e, 306);
        if (e.TryGetValue(34665, out var exif)) ExifIfd(t, t.Scalar(exif), info);
        if (e.TryGetValue(34853, out var gps)) Gps(t, t.Scalar(gps), info);
    }

    private static void ExifIfd(TiffReader t, long rel, ExifInfo info)
    {
        var e = Entries(t, rel);
        if (Rational(t, e, 33434) is { } exp) info.Exposure = [exp.Num, exp.Den];
        info.FNumber ??= Number(t, e, 33437);
        info.Iso ??= Int(t, e, 34855);
        info.Date = Ascii(t, e, 36867) ?? info.Date;
        info.Offset ??= Ascii(t, e, 36881);
        info.Bias ??= Number(t, e, 37380, signed: true);
        info.Flash ??= Int(t, e, 37385);
        info.Focal ??= Number(t, e, 37386);
        info.Width ??= Int(t, e, 40962);
        info.Height ??= Int(t, e, 40963);
        info.Focal35 ??= Int(t, e, 41989);
        info.Lens ??= Ascii(t, e, 42036);
        info.ColorSpace ??= Int(t, e, 40961);
        if (e.TryGetValue(40965, out var interop))
        {
            var ie = Entries(t, t.Scalar(interop));
            info.Interop ??= Ascii(t, ie, 1);
        }
        if (e.TryGetValue(37500, out var note)) MakerNote(t, note, info);
    }

    /// <summary>
    /// Fujifilm's MakerNote: "FUJIFILM", then a little-endian offset (from the note's start) to its IFD, whose
    /// offsets are from the note's start too, whatever the outer TIFF's byte order.
    /// </summary>
    private static void MakerNote(TiffReader t, long entry, ExifInfo info)
    {
        var (at, len) = t.Blob(entry);
        if (at < 0 || len < 16) return;
        var head = t.Src.Bytes(at, 12);
        if (!head.AsSpan(0, 8).SequenceEqual("FUJIFILM"u8)) return;
        var fuji = new TiffReader(t.Src, at, at + len, false);
        var e = Entries(fuji, BinaryPrimitives.ReadUInt32LittleEndian(head.AsSpan(8)));
        info.FilmMode ??= Int(fuji, e, 0x1401);
        info.Saturation ??= Int(fuji, e, 0x1003);
    }

    private static void Gps(TiffReader t, long rel, ExifInfo info)
    {
        var e = Entries(t, rel);
        info.Lat ??= Degrees(t, e, 2, Ascii(t, e, 1));
        info.Lon ??= Degrees(t, e, 4, Ascii(t, e, 3));
    }

    private static double? Degrees(TiffReader t, Dictionary<int, long> e, int tag, string? reference)
    {
        if (!e.TryGetValue(tag, out var entry) || Rationals(t, entry, false) is not { Length: 3 } r) return null;
        if (r.Any(x => x.Den == 0)) return null;
        var v = (double)r[0].Num / r[0].Den + (double)r[1].Num / r[1].Den / 60 + (double)r[2].Num / r[2].Den / 3600;
        return reference is "S" or "W" ? -v : v;
    }

    private static string? Ascii(TiffReader t, Dictionary<int, long> e, int tag)
    {
        if (!e.TryGetValue(tag, out var entry) || t.U16(entry + 2) != 2) return null;
        long count = t.U32(entry + 4);
        if (count == 0 || count > 1024) return null;
        var at = count <= 4 ? entry + 8 : t.Start + t.U32(entry + 8);
        if (at < t.Start || at + count > t.End) return null;
        var text = Encoding.UTF8.GetString(t.Src.Bytes(at, (int)count)).TrimEnd('\0', ' ');
        var nul = text.IndexOf('\0');
        if (nul >= 0) text = text[..nul].TrimEnd();
        return text.Length == 0 ? null : text;
    }

    private static int? Int(TiffReader t, Dictionary<int, long> e, int tag) =>
        e.TryGetValue(tag, out var entry) && t.Values(entry) is { Length: > 0 } v ? (int)Math.Min(v[0], int.MaxValue) : null;

    private static (long Num, long Den)? Rational(TiffReader t, Dictionary<int, long> e, int tag, bool signed = false) =>
        e.TryGetValue(tag, out var entry) && Rationals(t, entry, signed) is { Length: > 0 } r && r[0].Den != 0 ? r[0] : null;

    private static double? Number(TiffReader t, Dictionary<int, long> e, int tag, bool signed = false) =>
        Rational(t, e, tag, signed) is { } r ? (double)r.Num / r.Den : null;

    /// <summary>RATIONAL (5) or SRATIONAL (10) values, at most 16.</summary>
    private static (long Num, long Den)[]? Rationals(TiffReader t, long entry, bool signed)
    {
        int type = t.U16(entry + 2);
        if (type is not (5 or 10)) return null;
        long count = t.U32(entry + 4);
        if (count == 0 || count > 16) return null;
        var at = t.Start + t.U32(entry + 8);
        if (at < t.Start || at + count * 8 > t.End) return null;
        var r = new (long, long)[count];
        for (var i = 0; i < count; i++)
        {
            long n = t.U32(at + i * 8), d = t.U32(at + i * 8 + 4);
            r[i] = type == 10 || signed ? ((int)(uint)n, (int)(uint)d) : (n, d);
        }
        return r;
    }

    /// <summary>Other formats: what WIC's metadata reader gives (needs a decoder for the format).</summary>
    private static void Wic(string path, ExifInfo info)
    {
        try
        {
            using var s = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var frame = BitmapDecoder.Create(s, BitmapCreateOptions.DelayCreation, BitmapCacheOption.None).Frames[0];
            info.Width ??= frame.PixelWidth;
            info.Height ??= frame.PixelHeight;
            if (frame.Metadata is not BitmapMetadata m) return;
            object? Q(string q) { try { return m.GetQuery(q); } catch (Exception) { return null; } }
            info.Make ??= Q("System.Photo.CameraManufacturer") as string;
            info.Model ??= Q("System.Photo.CameraModel") as string;
            info.Lens ??= Q("System.Photo.LensModel") as string;
            info.FNumber ??= Q("System.Photo.FNumber") as double?;
            info.Focal ??= Q("System.Photo.FocalLength") as double?;
            info.Iso ??= Q("System.Photo.ISOSpeed") is ushort iso ? iso : null;
            if (info.Exposure is null && Q("System.Photo.ExposureTime") is double sec && sec > 0)
                info.Exposure = sec < 1 ? [1, (long)Math.Round(1 / sec)] : [(long)Math.Round(sec * 10), 10];
            if (info.Date is null && Q("System.Photo.DateTaken") is System.Runtime.InteropServices.ComTypes.FILETIME ft)
            {
                var ticks = ((long)ft.dwHighDateTime << 32) | (uint)ft.dwLowDateTime;
                info.Date = DateTime.FromFileTime(ticks).ToString("yyyy:MM:dd HH:mm:ss");
            }
        }
        catch (Exception ex) when (ex is NotSupportedException or FileFormatException or InvalidOperationException or ArgumentException
            or IOException or UnauthorizedAccessException or System.Runtime.InteropServices.COMException) { }
    }
}

/// <summary>An ICC profile's description (its 'desc' tag: ICC v2 textDescriptionType or v4 mluc). Untrusted bytes.</summary>
public static class Icc
{
    public static string? Description(ReadOnlySpan<byte> p)
    {
        if (p.Length < 132) return null;
        var count = BinaryPrimitives.ReadUInt32BigEndian(p[128..]);
        if (count > 256 || 132 + count * 12L > p.Length) return null;
        for (var i = 0; i < (int)count; i++)
        {
            var e = p.Slice(132 + i * 12, 12);
            if (!e[..4].SequenceEqual("desc"u8)) continue;
            long off = BinaryPrimitives.ReadUInt32BigEndian(e[4..]), size = BinaryPrimitives.ReadUInt32BigEndian(e[8..]);
            if (size < 12 || size > p.Length || off > p.Length - size) return null;
            var t = p.Slice((int)off, (int)size);
            if (t[..4].SequenceEqual("desc"u8))
            {
                var n = BinaryPrimitives.ReadUInt32BigEndian(t[8..]);
                if (n == 0 || n > t.Length - 12) return null;
                return Clean(Encoding.ASCII.GetString(t.Slice(12, (int)n)));
            }
            if (t[..4].SequenceEqual("mluc"u8) && t.Length >= 28)
            {
                // The first record: language, country, length, offset (from the tag's start); UTF-16BE.
                long len = BinaryPrimitives.ReadUInt32BigEndian(t[20..]), at = BinaryPrimitives.ReadUInt32BigEndian(t[24..]);
                if (len == 0 || len > 512 || at > t.Length - len) return null;
                return Clean(Encoding.BigEndianUnicode.GetString(t.Slice((int)at, (int)len)));
            }
            return null;
        }
        return null;
    }

    private static string? Clean(string s)
    {
        s = s.Split('\0')[0].Trim();
        return s.Length == 0 ? null : s;
    }
}
