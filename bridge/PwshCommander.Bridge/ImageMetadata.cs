// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Media.Imaging;

namespace PwshCommander.Bridge;

/// <summary>
/// EXIF orientations (1–8) as a mirror and a clockwise turn of the stored picture (shown = turn ∘ mirror), and what
/// an orientation becomes when the picture as shown is mirrored and turned (API 1.16).
/// </summary>
public static class ImageOrientation
{
    private static readonly (bool Mirror, int Turn)[] Parts =
        [(false, 0), (false, 0), (true, 0), (false, 180), (true, 180), (true, 270), (false, 90), (true, 90), (false, 270)];

    /// <summary>
    /// The orientation after mirroring the picture as shown (<paramref name="flip"/>: Horizontal, Vertical, or null
    /// for none), then turning it <paramref name="rotate"/> degrees clockwise.
    /// </summary>
    public static int Compose(int orientation, string? flip, int rotate)
    {
        var (m, t) = Parts[orientation is >= 1 and <= 8 ? orientation : 1];
        if (string.Equals(flip, "Horizontal", StringComparison.OrdinalIgnoreCase)) (m, t) = (!m, Normal(-t));
        else if (string.Equals(flip, "Vertical", StringComparison.OrdinalIgnoreCase)) (m, t) = (!m, Normal(180 - t));
        t = Normal(t + rotate);
        for (var i = 1; i <= 8; i++)
            if (Parts[i] == (m, t)) return i;
        return 1;
    }

    /// <summary>Degrees as 0, 90, 180 or 270 (clockwise).</summary>
    public static int Normal(int degrees) => (degrees % 360 + 360) % 360;
}

/// <summary>
/// Edits of image files that leave the picture's bytes as they are (API 1.16): metadata removed from JPEG, PNG and
/// WebP, and a JPEG's EXIF orientation flag set. Pure: bytes in, bytes out.
/// </summary>
public static class ImageBytes
{
    /// <summary>What an edit gave: the new bytes, what was removed, and the EXIF orientation before and after.</summary>
    public sealed record Result(byte[] Bytes, IReadOnlyList<string> Removed, int Before, int After, bool Changed);

    /// <summary>Jpeg, Png or Webp by the file's first bytes; null for anything else.</summary>
    public static string? Sniff(ReadOnlySpan<byte> d)
    {
        if (d.Length >= 4 && d[0] == 0xFF && d[1] == 0xD8 && d[2] == 0xFF) return "Jpeg";
        if (d.Length >= 8 && d[..8].SequenceEqual(PngSignature)) return "Png";
        if (d.Length >= 12 && d[..4].SequenceEqual("RIFF"u8) && d[8..12].SequenceEqual("WEBP"u8)) return "Webp";
        return null;
    }

    private static readonly byte[] PngSignature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

    /// <summary>
    /// Removes metadata (<paramref name="strip"/>) and/or mirrors and turns a JPEG by its orientation flag. Throws
    /// <see cref="InvalidDataException"/> for a file it cannot read and <see cref="NotSupportedException"/> for an edit
    /// the format does not take losslessly.
    /// </summary>
    public static Result Edit(byte[] data, bool strip, string? flip, int rotate)
    {
        var format = Sniff(data) ?? throw new NotSupportedException("Only JPEG, PNG and WebP are edited without re-encoding.");
        var turn = flip is not null || ImageOrientation.Normal(rotate) != 0;
        if (turn && format != "Jpeg") throw new NotSupportedException($"Only JPEG turns without re-encoding (by its orientation flag); {format.ToUpperInvariant()} is re-encoded (Convert-PcImage -Rotate -Flip).");
        return format switch
        {
            "Jpeg" => Jpeg(data, strip, flip, rotate, turn),
            "Png" => Png(data),
            _ => Webp(data),
        };
    }

    // ------------------------------------------------------------------ JPEG

    private sealed record Segment(byte Marker, int Start, int End)
    {
        public int Payload => Start + 4;
    }

    private static InvalidDataException Bad(string why) => new("Not a JPEG that can be read: " + why + ".");

    /// <summary>The segments before the first scan, where the scans start, and where the image ends (after EOI).</summary>
    private static (List<Segment> Head, int Scans, int End) Parse(byte[] d)
    {
        var head = new List<Segment>();
        var i = 2;
        while (true)
        {
            while (i + 1 < d.Length && d[i] == 0xFF && d[i + 1] == 0xFF) i++; // fill bytes
            if (i + 4 > d.Length || d[i] != 0xFF) throw Bad("no image data");
            var m = d[i + 1];
            if (m == 0xDA) break;
            if (m == 0xD9) throw Bad("no image data");
            if (m is 0x01 or >= 0xD0 and <= 0xD7)
            {
                head.Add(new Segment(m, i, i + 2));
                i += 2;
                continue;
            }
            var len = d[i + 2] << 8 | d[i + 3];
            if (len < 2 || i + 2 + len > d.Length) throw Bad("a segment runs past the end");
            head.Add(new Segment(m, i, i + 2 + len));
            i += 2 + len;
        }
        var scans = i;
        // The scans and the tables between them (progressive JPEG) up to EOI; a file cut short ends where it ends.
        while (i + 3 < d.Length)
        {
            while (i + 1 < d.Length && d[i] == 0xFF && d[i + 1] == 0xFF) i++;
            if (d[i] != 0xFF) return (head, scans, d.Length);
            var m = d[i + 1];
            if (m == 0xD9) return (head, scans, i + 2);
            if (m is >= 0xD0 and <= 0xD7)
            {
                i += 2;
                continue;
            }
            var len = d[i + 2] << 8 | d[i + 3];
            i += 2 + len;
            if (m != 0xDA) continue;
            // Entropy-coded data: up to the next marker that is not a stuffed byte (FF 00) or a restart.
            while (i + 1 < d.Length)
            {
                if (d[i] == 0xFF && d[i + 1] != 0x00 && d[i + 1] is not (>= 0xD0 and <= 0xD7)) break;
                i++;
            }
        }
        return (head, scans, d.Length);
    }

    private static bool Starts(byte[] d, Segment s, ReadOnlySpan<byte> id) =>
        s.End - s.Payload >= id.Length && d.AsSpan(s.Payload, id.Length).SequenceEqual(id);

    private static readonly byte[] ExifId = "Exif\0\0"u8.ToArray();
    private static readonly byte[] XmpId = "http://ns.adobe.com/xap/1.0/\0"u8.ToArray();
    private static readonly byte[] XmpExtensionId = "http://ns.adobe.com/xmp/extension/\0"u8.ToArray();

    private static bool IsExif(byte[] d, Segment s) => s.Marker == 0xE1 && Starts(d, s, ExifId) && s.End - s.Payload >= 14;
    private static bool IsXmp(byte[] d, Segment s) => s.Marker == 0xE1 && (Starts(d, s, XmpId) || Starts(d, s, XmpExtensionId));

    /// <summary>What a segment is, for the list of what was removed; null for the segments a picture needs.</summary>
    private static string? Metadata(byte[] d, Segment s)
    {
        if (s.Marker == 0xFE) return "comment";
        if (s.Marker is < 0xE0 or > 0xEF) return null;
        return s.Marker switch
        {
            0xE0 when Starts(d, s, "JFIF\0"u8) => null,
            0xE0 when Starts(d, s, "JFXX\0"u8) => "thumbnail",
            0xE1 when IsExif(d, s) => "EXIF",
            0xE1 when IsXmp(d, s) => "XMP",
            0xE2 when Starts(d, s, "ICC_PROFILE\0"u8) => null,
            0xE2 when Starts(d, s, "MPF\0"u8) => "MPF",
            0xED => "IPTC",
            0xEE when Starts(d, s, "Adobe"u8) => null,
            _ => $"APP{s.Marker - 0xE0}",
        };
    }

    /// <summary>A TIFF block (EXIF) in a byte array: its byte order and numbers.</summary>
    private readonly struct Tiff(byte[] d, int start, int end)
    {
        public readonly byte[] D = d;
        public readonly int Start = start, End = end;
        public bool Little => D[Start] == (byte)'I';
        public int U16(int p) => Little ? D[p] | D[p + 1] << 8 : D[p] << 8 | D[p + 1];
        public long U32(int p) => Little ? (uint)(D[p] | D[p + 1] << 8 | D[p + 2] << 16 | D[p + 3] << 24) : (uint)(D[p] << 24 | D[p + 1] << 16 | D[p + 2] << 8 | D[p + 3]);
        public void Put16(byte[] to, int p, int v)
        {
            if (Little) { to[p] = (byte)v; to[p + 1] = (byte)(v >> 8); }
            else { to[p] = (byte)(v >> 8); to[p + 1] = (byte)v; }
        }
        public void Put32(byte[] to, int p, long v)
        {
            if (Little) { to[p] = (byte)v; to[p + 1] = (byte)(v >> 8); to[p + 2] = (byte)(v >> 16); to[p + 3] = (byte)(v >> 24); }
            else { to[p] = (byte)(v >> 24); to[p + 1] = (byte)(v >> 16); to[p + 2] = (byte)(v >> 8); to[p + 3] = (byte)v; }
        }
        public bool Valid => End - Start >= 8 && (D[Start] == 'I' && D[Start + 1] == 'I' || D[Start] == 'M' && D[Start + 1] == 'M') && U16(Start + 2) == 42;
        /// <summary>IFD0's position, its entry count, and where its orientation entry is (-1: none).</summary>
        public (int Ifd, int Count, int Entry) Ifd0()
        {
            var ifd = Start + (int)Math.Min(U32(Start + 4), int.MaxValue - Start);
            if (ifd < Start + 8 || ifd + 2 > End) return (-1, 0, -1);
            var n = U16(ifd);
            if (ifd + 2 + 12 * n + 4 > End) return (-1, 0, -1);
            for (var k = 0; k < n; k++)
                if (U16(ifd + 2 + 12 * k) == 274) return (ifd, n, ifd + 2 + 12 * k);
            return (ifd, n, -1);
        }
    }

    private static Tiff? ExifOf(byte[] d, Segment s)
    {
        var t = new Tiff(d, s.Payload + ExifId.Length, s.End);
        return t.Valid ? t : null;
    }

    private static int OrientationOf(byte[] d, List<Segment> head)
    {
        foreach (var s in head)
        {
            if (!IsExif(d, s) || ExifOf(d, s) is not { } t) continue;
            var (_, _, entry) = t.Ifd0();
            if (entry < 0) return 1;
            var v = t.U16(entry + 8);
            return v is >= 1 and <= 8 ? v : 1;
        }
        return 1;
    }

    /// <summary>An APP1 EXIF segment that holds only the orientation (big-endian TIFF, one IFD with one entry).</summary>
    private static byte[] MinimalExif(int orientation)
    {
        byte[] tiff = [(byte)'M', (byte)'M', 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, (byte)orientation, 0, 0, 0, 0, 0, 0];
        var payload = ExifId.Concat(tiff).ToArray();
        var len = payload.Length + 2;
        return [0xFF, 0xE1, (byte)(len >> 8), (byte)len, .. payload];
    }

    /// <summary>
    /// The EXIF segment with its orientation set: the value changed in place, or (no orientation entry) IFD0 written
    /// again at the end of the block with the entry added, so no offset in the block moves.
    /// </summary>
    private static byte[] WithOrientation(byte[] d, Segment s, Tiff t, int orientation)
    {
        var bytes = d.AsSpan(s.Start, s.End - s.Start).ToArray();
        var (ifd, n, entry) = t.Ifd0();
        if (ifd < 0) throw Bad("its EXIF block cannot be read");
        if (entry >= 0)
        {
            t.Put16(bytes, entry + 8 - s.Start, orientation);
            t.Put16(bytes, entry + 10 - s.Start, 0);
            t.Put16(bytes, entry + 2 - s.Start, 3); // SHORT
            t.Put32(bytes, entry + 4 - s.Start, 1);
            return bytes;
        }
        var tiffLength = t.End - t.Start;
        var pad = tiffLength % 2;
        var at = tiffLength + pad; // the new IFD0, relative to the TIFF header
        var size = 2 + 12 * (n + 1) + 4;
        var result = new byte[bytes.Length + pad + size];
        bytes.CopyTo(result, 0);
        var tiffAt = t.Start - s.Start;
        var p = tiffAt + at;
        t.Put16(result, p, n + 1);
        var written = 0;
        var added = false;
        for (var k = 0; k < n; k++)
        {
            var src = ifd + 2 + 12 * k;
            if (!added && t.U16(src) > 274)
            {
                PutOrientation(result, p + 2 + 12 * written++);
                added = true;
            }
            Array.Copy(d, src, result, p + 2 + 12 * written++, 12);
        }
        if (!added) PutOrientation(result, p + 2 + 12 * written);
        Array.Copy(d, ifd + 2 + 12 * n, result, p + 2 + 12 * (n + 1), 4); // the next IFD (the thumbnail's)
        t.Put32(result, tiffAt + 4, at);
        var len = result.Length - 2;
        if (len > 0xFFFF) throw new NotSupportedException("Its EXIF block is too large to add the orientation to.");
        result[2] = (byte)(len >> 8);
        result[3] = (byte)len;
        return result;

        void PutOrientation(byte[] to, int e)
        {
            t.Put16(to, e, 274);
            t.Put16(to, e + 2, 3);
            t.Put32(to, e + 4, 1);
            t.Put16(to, e + 8, orientation);
            t.Put16(to, e + 10, 0);
        }
    }

    /// <summary>An XMP segment's tiff:Orientation set (a single digit, so its length stays).</summary>
    private static byte[] XmpWithOrientation(byte[] d, Segment s, int orientation)
    {
        var bytes = d.AsSpan(s.Start, s.End - s.Start).ToArray();
        var text = Encoding.Latin1.GetString(bytes);
        var changed = Regex.Replace(text, @"(tiff:Orientation\s*(?:=\s*[""']|>))[1-8](?=[""'<])", m => m.Groups[1].Value + orientation);
        return changed == text ? bytes : Encoding.Latin1.GetBytes(changed);
    }

    private static Result Jpeg(byte[] d, bool strip, string? flip, int rotate, bool turn)
    {
        var (head, scans, end) = Parse(d);
        var before = OrientationOf(d, head);
        var after = turn ? ImageOrientation.Compose(before, flip, rotate) : before;
        var removed = new List<string>();
        using var o = new MemoryStream(d.Length + 64);
        o.Write(d, 0, 2);
        var exifDone = false;
        // A new EXIF segment (only the orientation) where the old one goes or there is none: after JFIF's APP0, where
        // there is one, else first.
        var fresh = strip || !head.Any(s => IsExif(d, s) && ExifOf(d, s) is not null);
        void InsertExif()
        {
            if (!fresh || exifDone || after == 1) return;
            o.Write(MinimalExif(after));
            exifDone = true;
        }
        var jfifFirst = head.Count > 0 && head[0].Marker == 0xE0 && Metadata(d, head[0]) is null;
        if (!jfifFirst) InsertExif();
        foreach (var s in head)
        {
            var what = Metadata(d, s);
            if (strip && what is not null)
            {
                if (!removed.Contains(what)) removed.Add(what);
            }
            else if (turn && IsExif(d, s) && ExifOf(d, s) is { } t && !exifDone)
            {
                o.Write(WithOrientation(d, s, t, after));
                exifDone = true;
            }
            else if (turn && IsXmp(d, s)) o.Write(XmpWithOrientation(d, s, after));
            else o.Write(d, s.Start, s.End - s.Start);
            if (s == head[0] && jfifFirst) InsertExif();
        }
        o.Write(d, scans, end - scans);
        if (end < d.Length)
        {
            if (strip) removed.Add($"{GetPcFolderUsageCommand.FormatBytes(d.Length - end)} after the picture");
            else o.Write(d, end, d.Length - end);
        }
        var bytes = o.ToArray();
        return new Result(bytes, removed, before, after, !bytes.AsSpan().SequenceEqual(d));
    }

    // ------------------------------------------------------------------ PNG

    /// <summary>The chunks a PNG's picture needs (colour, transparency, animation); the rest (text, EXIF, time…) go.</summary>
    private static readonly HashSet<string> PngKeep =
        ["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "cLLI", "bKGD", "hIST", "pHYs", "sPLT", "acTL", "fcTL", "fdAT"];

    private static Result Png(byte[] d)
    {
        var removed = new List<string>();
        using var o = new MemoryStream(d.Length);
        o.Write(d, 0, 8);
        var i = 8;
        var ended = false;
        while (i + 12 <= d.Length)
        {
            var len = (long)d[i] << 24 | (long)d[i + 1] << 16 | (long)d[i + 2] << 8 | d[i + 3];
            var type = Encoding.ASCII.GetString(d, i + 4, 4);
            var next = i + 12 + len;
            if (next > d.Length) throw new InvalidDataException($"Not a PNG that can be read: the {type} chunk runs past the end.");
            if (PngKeep.Contains(type)) o.Write(d, i, (int)(next - i));
            else
            {
                var what = type switch
                {
                    "iTXt" when len >= 17 && Encoding.ASCII.GetString(d, i + 8, 17) == "XML:com.adobe.xmp" => "XMP",
                    "tEXt" or "zTXt" or "iTXt" => "text",
                    "eXIf" => "EXIF",
                    "tIME" => "time",
                    _ => type,
                };
                if (!removed.Contains(what)) removed.Add(what);
            }
            i = (int)next;
            if (type == "IEND")
            {
                ended = true;
                break;
            }
        }
        if (!ended) throw new InvalidDataException("Not a PNG that can be read: it has no end (IEND).");
        if (i < d.Length) removed.Add($"{GetPcFolderUsageCommand.FormatBytes(d.Length - i)} after the picture");
        var bytes = o.ToArray();
        return new Result(bytes, removed, 1, 1, !bytes.AsSpan().SequenceEqual(d));
    }

    // ------------------------------------------------------------------ WebP

    private static Result Webp(byte[] d)
    {
        var removed = new List<string>();
        var riffEnd = (int)Math.Min(d.Length, 8L + BitConverter.ToUInt32(d, 4));
        using var o = new MemoryStream(d.Length);
        o.Write(d, 0, 12);
        var i = 12;
        var vp8x = -1;
        while (i + 8 <= riffEnd)
        {
            var type = Encoding.ASCII.GetString(d, i, 4);
            var size = (long)BitConverter.ToUInt32(d, i + 4);
            var next = i + 8 + size + (size & 1);
            if (next > riffEnd) next = riffEnd; // a last chunk without its pad byte
            if (i + 8 + size > riffEnd) throw new InvalidDataException($"Not a WebP that can be read: the {type.Trim()} chunk runs past the end.");
            if (type is "EXIF" or "XMP ")
            {
                var what = type.Trim();
                if (!removed.Contains(what)) removed.Add(what);
            }
            else
            {
                if (type == "VP8X") vp8x = (int)o.Position + 8;
                o.Write(d, i, (int)(next - i));
            }
            i = (int)next;
        }
        var bytes = o.ToArray();
        if (vp8x >= 0) bytes[vp8x] &= unchecked((byte)~(0x08 | 0x04)); // the EXIF and XMP flags
        BitConverter.TryWriteBytes(bytes.AsSpan(4), (uint)(bytes.Length - 8));
        if (riffEnd < d.Length) removed.Add($"{GetPcFolderUsageCommand.FormatBytes(d.Length - riffEnd)} after the picture");
        return new Result(bytes, removed, 1, 1, !bytes.AsSpan().SequenceEqual(d));
    }
}

/// <summary>
/// Removes metadata from images (-Strip: EXIF with GPS, XMP, IPTC, comments, text chunks; the colour profile and the
/// orientation stay) and turns JPEGs by their EXIF orientation flag (-Rotate 90|180|270, -Flip Horizontal|Vertical:
/// mirrored first, then turned), without decoding the picture: JPEG, PNG and WebP; others are errors (Convert-PcImage
/// re-encodes them). Writes next to each image, or into -Destination, named by -NamePattern ([N]: the image's name);
/// the file's dates are kept. A source is never overwritten; an existing target is asked about in the app (-Force:
/// never). -ReplaceOriginal edits in place: the original to the Recycle Bin, once the result reads back; an image with
/// nothing to change is left alone (an Unchanged row). API 1.16.
/// <example>Edit-PcImageMetadata *.jpg -Strip -Destination D:\share</example>
/// </summary>
[Cmdlet(VerbsData.Edit, "PcImageMetadata", SupportsShouldProcess = true)]
[OutputType(typeof(PcImageResult))]
public sealed class EditPcImageMetadataCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName", "Path")]
    public string[] LiteralPath { get; set; } = [];

    /// <summary>Remove the metadata: EXIF (with GPS), XMP, IPTC, comments, text; the colour profile and orientation stay.</summary>
    [Parameter]
    public SwitchParameter Strip { get; set; }

    /// <summary>JPEG: turn clockwise by this many degrees (90, 180, 270; -90 is 270), by the orientation flag.</summary>
    [Parameter]
    public int Rotate { get; set; }

    /// <summary>JPEG: mirror (Horizontal: left and right; Vertical: top and bottom), before -Rotate.</summary>
    [Parameter]
    [ValidateSet("Horizontal", "Vertical", IgnoreCase = true)]
    public string? Flip { get; set; }

    /// <summary>The folder to write to (created when missing); default: next to each image.</summary>
    [Parameter]
    public string? Destination { get; set; }

    /// <summary>The name without extension; <c>[N]</c> is the image's own name. The extension stays.</summary>
    [Parameter]
    public string NamePattern { get; set; } = "[N]";

    [Parameter]
    public SwitchParameter ReplaceOriginal { get; set; }

    [Parameter]
    public SwitchParameter Force { get; set; }

    /// <summary>Shared with the caller (a job): carries -Force, "all" answers and the job's name.</summary>
    [Parameter(DontShow = true)]
    public OverwritePolicy? Policy { get; set; }

    private readonly List<string> _sources = [];

    protected override void BeginProcessing()
    {
        void Refuse(string message) => ThrowTerminatingError(new ErrorRecord(new ArgumentException(message), "PcImageMetadataOption", ErrorCategory.InvalidArgument, null));
        if (Rotate % 90 != 0 || Math.Abs(Rotate) > 270) Refuse($"-Rotate turns by 90, 180 or 270 degrees, not {Rotate}.");
        if (!Strip && Flip is null && ImageOrientation.Normal(Rotate) == 0) Refuse("Give -Strip, -Rotate or -Flip.");
        if (NamePattern.Length == 0 || NamePattern.IndexOfAny(System.IO.Path.GetInvalidFileNameChars()) >= 0) Refuse($"Not a valid file name pattern: {NamePattern}");
        if (ReplaceOriginal && !string.IsNullOrEmpty(Destination)) Refuse("-ReplaceOriginal edits each image in place: give no -Destination.");
    }

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            try
            {
                var full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(p, out var provider, out _);
                if (provider.Name != "FileSystem") throw new ArgumentException("Edit-PcImageMetadata works on files on disk: " + p);
                if (!File.Exists(full)) throw new FileNotFoundException(Directory.Exists(full) ? "Not a file: " + full : "Not found: " + full);
                _sources.Add(full);
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex, "PcImageMetadataPath", ErrorCategory.ObjectNotFound, p));
            }
        }
    }

    protected override void EndProcessing()
    {
        var policy = Policy ?? new OverwritePolicy();
        if (Force) policy.Force = true;
        policy.Stopping = () => Stopping;
        string? dest = null;
        if (!string.IsNullOrEmpty(Destination))
        {
            dest = SessionState.Path.GetUnresolvedProviderPathFromPSPath(Destination, out var provider, out _);
            if (provider.Name != "FileSystem") ThrowTerminatingError(new ErrorRecord(new ArgumentException("The destination must be a folder on disk: " + Destination), "PcImageMetadataDestination", ErrorCategory.InvalidArgument, Destination));
            if (File.Exists(dest)) ThrowTerminatingError(new ErrorRecord(new ArgumentException("The destination is a file: " + dest), "PcImageMetadataDestination", ErrorCategory.InvalidArgument, Destination));
        }
        var turn = Flip is not null || ImageOrientation.Normal(Rotate) != 0;
        var doing = Strip && turn ? "Remove the metadata of and turn" : Strip ? "Remove the metadata of" : "Turn";
        var targets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var src in _sources)
        {
            if (Stopping) return;
            try
            {
                var name = NamePattern.Replace("[N]", System.IO.Path.GetFileNameWithoutExtension(src), StringComparison.OrdinalIgnoreCase);
                var target = System.IO.Path.Combine(dest ?? System.IO.Path.GetDirectoryName(src)!, name + System.IO.Path.GetExtension(src));
                var itself = string.Equals(target, src, StringComparison.OrdinalIgnoreCase);
                if (itself && !ReplaceOriginal) throw new IOException($"Would replace the image itself: {src} (choose another folder or name, or -ReplaceOriginal).");
                if (ReplaceOriginal && !itself) throw new IOException($"-ReplaceOriginal keeps the name: give no -NamePattern ({System.IO.Path.GetFileName(target)}).");
                if (!targets.Add(target)) throw new IOException($"Another image is already written to {target}.");
                if (ReplaceOriginal && MediaReplace.NoRecycleBin(src) is { } why) throw new IOException(why);
                var data = File.ReadAllBytes(src);
                var edit = ImageBytes.Edit(data, Strip, Flip, Rotate);
                var format = ImageBytes.Sniff(data)!;
                if (!ShouldProcess(target, ReplaceOriginal ? $"{doing} {src} in place (the original to the Recycle Bin)" : $"{doing} {src}"))
                {
                    WriteObject(Row("WhatIf", src, target, format, data.Length, null, edit));
                    continue;
                }
                if (ReplaceOriginal && !edit.Changed)
                {
                    WriteObject(Row("Unchanged", src, target, format, data.Length, null, edit));
                    continue;
                }
                if (Directory.Exists(target)) throw new IOException("A folder has that name: " + target);
                if (!itself && File.Exists(target))
                {
                    var choice = policy.Decide(target, ItemFacts.Of(new FileInfo(src)), ItemFacts.Of(new FileInfo(target)));
                    if (choice == OverwriteChoice.Cancel)
                    {
                        WriteError(new ErrorRecord(new OverwriteCancelledException(), "PcImageMetadataCancelled", ErrorCategory.OperationStopped, null));
                        return;
                    }
                    if (choice == OverwriteChoice.Skip)
                    {
                        WriteObject(Row("Skipped", src, target, format, data.Length, null, edit, "exists"));
                        continue;
                    }
                }
                Write(src, target, edit.Bytes);
                WriteObject(Row(ReplaceOriginal ? "Replaced" : "Converted", src, target, format, data.Length, edit.Bytes.Length, edit));
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                var category = ex is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ex is NotSupportedException or InvalidDataException ? ErrorCategory.InvalidData : ErrorCategory.WriteError;
                var error = ex is NotSupportedException or InvalidDataException ? new IOException($"{System.IO.Path.GetFileName(src)}: {ex.Message}", ex) : ex;
                WriteError(new ErrorRecord(error, "PcImageMetadata", category, src));
            }
        }
    }

    /// <summary>Writes the edited bytes to a temporary file next to the target, then moves it there (or replaces the original).</summary>
    private void Write(string src, string target, byte[] bytes)
    {
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(target)!);
        var part = MediaTemp.Name(target, System.IO.Path.GetExtension(target));
        var keep = false;
        try
        {
            File.WriteAllBytes(part, bytes);
            if (ReplaceOriginal)
            {
                // Only a result that reads back takes the original's place (where Windows has the codec).
                try
                {
                    using var s = new FileStream(part, FileMode.Open, FileAccess.Read, FileShare.Read);
                    var decoder = BitmapDecoder.Create(s, BitmapCreateOptions.PreservePixelFormat | BitmapCreateOptions.IgnoreColorProfile, BitmapCacheOption.OnLoad);
                    if (decoder.Frames.Count == 0 || decoder.Frames[0].PixelWidth == 0) throw new InvalidDataException("no picture");
                }
                catch (Exception ex) when (!Media.NoCodec(ex))
                {
                    throw new IOException($"The result for {System.IO.Path.GetFileName(src)} does not read back, so the original is kept: {ex.Message}", ex);
                }
                MediaReplace.Replace(part, src, target, () => keep = true);
                return;
            }
            var info = new FileInfo(src);
            File.SetCreationTimeUtc(part, info.CreationTimeUtc);
            File.SetLastWriteTimeUtc(part, info.LastWriteTimeUtc);
            File.Move(part, target, overwrite: true);
            keep = true;
        }
        finally
        {
            if (!keep && File.Exists(part)) MediaTemp.Delete(part);
        }
    }

    private static PcImageResult Row(string status, string src, string target, string format, long sourceLength, long? length, ImageBytes.Result edit, string? note = null) => new()
    {
        Status = status,
        Source = src,
        Path = target,
        Format = format,
        SourceLength = sourceLength,
        Length = length,
        Engine = "lossless",
        Note = note ?? Describe(edit),
    };

    /// <summary>What the edit does, for the result's note: removed EXIF, XMP; orientation 6 → 3.</summary>
    internal static string Describe(ImageBytes.Result edit)
    {
        var parts = new List<string>();
        if (edit.Removed.Count > 0) parts.Add("removed " + string.Join(", ", edit.Removed));
        if (edit.After != edit.Before) parts.Add($"orientation {edit.Before} → {edit.After}");
        else if (edit.Removed.Count > 0 && edit.After != 1) parts.Add("orientation kept");
        return parts.Count > 0 ? string.Join("; ", parts) : "nothing to change";
    }
}
