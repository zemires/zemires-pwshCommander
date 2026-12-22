// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace PwshCommander.Bridge;

/// <summary>
/// Local files for the media viewer (F3 on images, video, audio). The app reads them through its own
/// protocol, so they must be plain files: entries inside zip archives are extracted to %TEMP%, and
/// images Chromium cannot show (HEIC/HEIF, TIFF…) are decoded by Windows (WIC, with the codecs the user
/// installed, e.g. the HEIF Image Extension) into a PNG. Results are cached by path, size and time.
/// </summary>
internal sealed class Media
{
    private static readonly string TempRoot = Path.Combine(Path.GetTempPath(), "pwshCommander");
    /// <summary>Longest side of a decoded image; larger ones are scaled down.</summary>
    private const int MaxSide = 8192;

    private readonly BlockingCollection<Action> _work = new();

    public Media()
    {
        // WIC through WPF: its decoders are happiest on an STA thread.
        var t = new Thread(() =>
        {
            foreach (var job in _work.GetConsumingEnumerable()) job();
        })
        { IsBackground = true, Name = "pwshCommander media" };
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
    }

    /// <summary>A local file with the content of path (decoded to PNG when decode is set).</summary>
    public Task<object> Get(string path, bool decode, string? raw = null)
    {
        var tcs = new TaskCompletionSource<object>(TaskCreationOptions.RunContinuationsAsynchronously);
        _work.Add(() =>
        {
            try
            {
                var file = Local(path, TimeSpan.FromSeconds(280));
                if (raw == "preview")
                {
                    // A camera raw (#166): its embedded JPEG; a file without one this reader knows (X3F) goes to
                    // Windows' raw codec when there is one, so the reply is the full resolution (#167).
                    var p = Preview(file);
                    if (p is null)
                    {
                        var f = Full(file);
                        tcs.SetResult(new { path = f.Path, width = f.Width, height = f.Height, full = true, fullAvailable = true });
                    }
                    else tcs.SetResult(new { path = p.Value.Path, width = p.Value.Width, height = p.Value.Height, full = false, fullAvailable = RawDecoder.Available });
                    return;
                }
                if (raw == "full")
                {
                    // The raw decoded by Windows (the Raw Image Extension, #167); width and height are the photo's own,
                    // before the scaling to MaxSide.
                    var f = Full(file);
                    tcs.SetResult(new { path = f.Path, width = f.Width, height = f.Height, full = true, fullAvailable = true });
                    return;
                }
                tcs.SetResult(new { path = decode ? Decode(file) : file });
            }
            catch (Exception ex) { tcs.SetException(ex); }
        });
        return tcs.Task;
    }

    /// <summary>
    /// The path itself for a file on disk; an extracted copy for a file in an archive. wait: how long a compressed tar
    /// or solid archive may take (<see cref="ArchiveBusyException"/>), by default 50 s. limit: the most bytes to unpack from one.
    /// </summary>
    internal static string Local(string path, TimeSpan? wait = null, long limit = long.MaxValue)
    {
        wait ??= TimeSpan.FromSeconds(50);
        if (!ArchivePath.TrySplit(path, out var zip, out var inner) || inner.Length == 0)
        {
            if (!File.Exists(path)) throw new FileNotFoundException("Not a file: " + path);
            return path;
        }
        var zipInfo = new FileInfo(zip);
        var dir = Path.Combine(TempRoot, "view", Hash($"{zip}|{zipInfo.Length}|{zipInfo.LastWriteTimeUtc.Ticks}"));
        var target = ArchivePath.SafeJoin(dir, ArchivePath.Inner(inner));
        if (File.Exists(target)) return target;
        var index = ArchiveCache.Index(zip, wait);
        var item = Archive.FileIn(index, inner);
        using var reader = index.Sequential ? null : index.OpenReader();
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var part = target + ".part";
        using (var src = reader?.Open(item.Target ?? item) ?? ArchiveCache.Content(index, item, wait, limit))
        using (var dst = File.Create(part))
            src.CopyTo(dst);
        File.Move(part, target, overwrite: true);
        ArchivePath.WriteMotw(target, ArchivePath.ReadMotw(zip));
        return target;
    }

    /// <summary>Decodes the first frame with WIC and writes it as PNG (cached).</summary>
    /// <summary>Decodes the first frame with WIC (oriented, longest side ≤ MaxSide) and writes it as PNG (cached).</summary>
    private static string Decode(string file)
    {
        var output = Path.Combine(TempRoot, "decoded", FileHash(file) + ".png");
        if (File.Exists(output)) return output;
        var frame = Scaled(WpfDecode(file));
        Write(new PngBitmapEncoder(), frame, output);
        return output;
    }

    /// <summary>
    /// A camera raw's full resolution (#167) as JPEG (quality 95; a 100-megapixel PNG is slow and large), cached as
    /// <c>&lt;hash&gt;-full-&lt;W&gt;x&lt;H&gt;.jpg</c> with the photo's own size (before scaling to MaxSide). The Raw Image
    /// Extension's decoder by name when installed (WPF would pick Windows' built-in DNG decoder, which gives only the
    /// preview of linear DNGs), turned by the EXIF orientation, which that decoder does not apply; else whatever WIC
    /// has (NoCodecMessage when nothing).
    /// </summary>
    private static (string Path, int Width, int Height) Full(string file)
    {
        var dir = Path.Combine(TempRoot, "decoded");
        var hash = FileHash(file);
        if (Directory.Exists(dir))
        {
            foreach (var cached in Directory.EnumerateFiles(dir, hash + "-full-*.jpg"))
            {
                var size = Path.GetFileNameWithoutExtension(cached)[(hash.Length + 6)..].Split('x');
                if (size.Length == 2 && int.TryParse(size[0], out var cw) && int.TryParse(size[1], out var ch)) return (cached, cw, ch);
            }
        }
        BitmapSource frame;
        int w, h;
        if (RawDecoder.Available)
        {
            (frame, w, h) = RawDecoder.Decode(file, MaxSide);
            var orientation = Exif.Read(file).Orientation ?? 1;
            frame = Orient(frame, orientation);
            if (orientation >= 5) (w, h) = (h, w);
        }
        else
        {
            frame = WpfDecode(file);
            (w, h) = (frame.PixelWidth, frame.PixelHeight);
            frame = Scaled(frame);
        }
        var output = Path.Combine(dir, $"{hash}-full-{w}x{h}.jpg");
        Write(new JpegBitmapEncoder { QualityLevel = 95 }, frame, output);
        return (output, w, h);
    }

    private static string FileHash(string file)
    {
        var info = new FileInfo(file);
        return Hash($"{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}");
    }

    /// <summary>The first frame through WPF's codec choice, oriented.</summary>
    private static BitmapSource WpfDecode(string file)
    {
        using var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        BitmapDecoder decoder;
        try { decoder = BitmapDecoder.Create(s, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad); }
        catch (Exception ex) when (NoCodec(ex)) { throw new NotSupportedException(NoCodecMessage(file), ex); }
        if (decoder.Frames.Count == 0) throw new InvalidOperationException("No image in " + file);
        return Oriented(decoder.Frames[0]);
    }

    private static BitmapSource Scaled(BitmapSource frame)
    {
        var longest = Math.Max(frame.PixelWidth, frame.PixelHeight);
        if (longest <= MaxSide) return frame;
        var scale = (double)MaxSide / longest;
        return new TransformedBitmap(frame, new ScaleTransform(scale, scale));
    }

    private static void Write(BitmapEncoder encoder, BitmapSource frame, string output)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(output)!);
        encoder.Frames.Add(BitmapFrame.Create(frame));
        var part = output + ".part";
        using (var o = File.Create(part)) encoder.Save(o);
        File.Move(part, output, overwrite: true);
    }

    /// <summary>Camera raw extensions (RAW_EXTENSIONS in src/shared/media.ts).</summary>
    private static readonly HashSet<string> RawExtensions = new(
        ["raf", "dng", "nef", "nrw", "cr2", "cr3", "crw", "arw", "srf", "sr2", "orf", "rw2", "pef", "srw", "3fr", "iiq", "erf", "mos", "mef", "x3f"],
        StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// The info panel's facts about the file beyond EXIF (#167): size and time, and from the decoder (headers only,
    /// no pixels) the upright pixel size, pixel format, frame count and the ICC profile's name. A raw's size comes
    /// from the Raw Image Extension's decoder (WPF's codec would give a DNG's preview); without it, none.
    /// </summary>
    private static void Describe(string file, ExifInfo info)
    {
        var fi = new FileInfo(file);
        info.FileSize = fi.Length;
        info.Modified = fi.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss", System.Globalization.CultureInfo.InvariantCulture);
        var turned = info.Orientation >= 5;
        try
        {
            if (RawExtensions.Contains(Path.GetExtension(file).TrimStart('.')))
            {
                if (!RawDecoder.Available) return;
                var (w, h) = RawDecoder.Size(file);
                (info.PixelWidth, info.PixelHeight) = turned ? (h, w) : (w, h);
                return;
            }
            using var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var decoder = BitmapDecoder.Create(s, BitmapCreateOptions.DelayCreation | BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.None);
            if (decoder.Frames.Count == 0) return;
            if (decoder.Frames.Count > 1) info.Frames = decoder.Frames.Count;
            var frame = decoder.Frames[0];
            (info.PixelWidth, info.PixelHeight) = turned ? (frame.PixelHeight, frame.PixelWidth) : (frame.PixelWidth, frame.PixelHeight);
            info.PixelFormat = frame.Format.ToString();
            if (frame.ColorContexts is { Count: > 0 } contexts)
            {
                using var profile = contexts[0].OpenProfileStream();
                var bytes = new byte[Math.Min(profile.Length, 4 << 20)];
                profile.ReadExactly(bytes);
                info.ColorProfile = Icc.Description(bytes);
            }
        }
        catch (Exception ex) when (ex is NotSupportedException or FileFormatException or InvalidOperationException or ArgumentException
            or IOException or UnauthorizedAccessException or System.Runtime.InteropServices.COMException or InvalidDataException) { }
    }

    /// <summary>The photo's EXIF for the viewer's info panel (#167), on the media thread (WIC is STA here).</summary>
    public Task<object> Info(string path)
    {
        var tcs = new TaskCompletionSource<object>(TaskCreationOptions.RunContinuationsAsynchronously);
        _work.Add(() =>
        {
            try
            {
                var file = Local(path);
                var info = Exif.Read(file);
                Describe(file, info);
                tcs.SetResult(Exif.ToReply(info));
            }
            catch (Exception ex) { tcs.SetException(ex); }
        });
        return tcs.Task;
    }

    /// <summary>The longest side of an image sent to a model (vision, #174 §7.3): what the providers work at.</summary>
    public const int VisionSide = 1568;

    /// <summary>
    /// An image for a model (vision, #174 §7.3): the first frame (a raw's embedded preview), oriented, longest side
    /// ≤ <see cref="VisionSide"/>, as JPEG at quality 85 (transparency on white). Base64 and the byte count.
    /// </summary>
    public Task<(string Data, int Bytes)> VisionJpeg(string path)
    {
        var tcs = new TaskCompletionSource<(string, int)>(TaskCreationOptions.RunContinuationsAsynchronously);
        _work.Add(() =>
        {
            try
            {
                var file = Local(path);
                var raw = RawExtensions.Contains(Path.GetExtension(file).TrimStart('.'));
                BitmapSource frame = raw && Preview(file) is { } p ? WpfDecode(p.Path) : WpfDecode(file);
                var longest = Math.Max(frame.PixelWidth, frame.PixelHeight);
                if (longest > VisionSide)
                {
                    var scale = (double)VisionSide / longest;
                    frame = new TransformedBitmap(frame, new ScaleTransform(scale, scale));
                }
                // JPEG has no alpha: draw on white, as a viewer shows a transparent image.
                if (frame.Format.Masks.Count == 4 || frame.Format == PixelFormats.Bgra32 || frame.Format == PixelFormats.Pbgra32)
                {
                    var visual = new DrawingVisual();
                    using (var dc = visual.RenderOpen())
                    {
                        var rect = new System.Windows.Rect(0, 0, frame.PixelWidth, frame.PixelHeight);
                        dc.DrawRectangle(Brushes.White, null, rect);
                        dc.DrawImage(frame, rect);
                    }
                    var target = new RenderTargetBitmap(frame.PixelWidth, frame.PixelHeight, 96, 96, PixelFormats.Pbgra32);
                    target.Render(visual);
                    frame = target;
                }
                var encoder = new JpegBitmapEncoder { QualityLevel = 85 };
                encoder.Frames.Add(BitmapFrame.Create(frame));
                using var ms = new MemoryStream();
                encoder.Save(ms);
                tcs.SetResult((Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length), (int)ms.Length));
            }
            catch (Exception ex) { tcs.SetException(ex); }
        });
        return tcs.Task;
    }

    /// <summary>
    /// A raw file's largest embedded JPEG (RawPreview), copied to %TEMP%\pwshCommander\decoded (cached by path, size
    /// and time); null when it has none. Chromium applies a JPEG's own EXIF orientation, so only a preview without
    /// one, in a raw whose IFD0 says it is turned, is decoded and turned here (and written as JPEG again).
    /// </summary>
    private static (string Path, int Width, int Height)? Preview(string file)
    {
        var info = new FileInfo(file);
        var jpg = Path.Combine(TempRoot, "decoded", Hash($"{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}") + "-preview.jpg");
        if (File.Exists(jpg))
        {
            using var h = File.OpenHandle(jpg);
            var src = new RawPreview.Source(h);
            if (Jpeg.Read(src, 0, src.Length) is { } j) return (jpg, j.Width, j.Height);
        }
        var found = RawPreview.Find(file);
        if (found is null) return null;
        Directory.CreateDirectory(Path.GetDirectoryName(jpg)!);
        var part = jpg + ".part";
        var turn = found.Orientation > 1 && found.Orientation <= 8 && !found.OwnOrientation;
        using (var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            s.Position = found.Offset;
            var bytes = new byte[found.Length];
            s.ReadExactly(bytes);
            if (turn)
            {
                using var ms = new MemoryStream(bytes);
                var frame = BitmapDecoder.Create(ms, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];
                var encoder = new JpegBitmapEncoder { QualityLevel = 92 };
                encoder.Frames.Add(BitmapFrame.Create(Orient(frame, found.Orientation)));
                using var o = File.Create(part);
                encoder.Save(o);
            }
            else File.WriteAllBytes(part, bytes);
        }
        File.Move(part, jpg, overwrite: true);
        var swap = turn && found.Orientation >= 5;
        return (jpg, swap ? found.Height : found.Width, swap ? found.Width : found.Height);
    }

    /// <summary>WIC has no decoder for the file's format (WINCODEC_ERR_COMPONENTNOTFOUND, or WPF's own refusal).</summary>
    internal static bool NoCodec(Exception ex) =>
        ex is NotSupportedException
        || (ex is System.Runtime.InteropServices.COMException com && (uint)com.HResult == 0x88982F50)
        || (ex is FileFormatException && ex.InnerException is System.Runtime.InteropServices.COMException { HResult: unchecked((int)0x88982F50) });

    /// <summary>
    /// What to install when Windows cannot decode a format: the Microsoft Store extension for it (#168), else a
    /// plain sentence. Public for the tests.
    /// </summary>
    public static string NoCodecMessage(string file)
    {
        var ext = Path.GetExtension(file).TrimStart('.').ToLowerInvariant();
        var extension = ext switch
        {
            "jxl" => "JPEG XL Image Extension",
            "heic" or "heif" or "hif" => "HEIF Image Extensions",
            "avif" => "AV1 Video Extension",
            "webp" => "Webp Image Extensions",
            "raf" or "dng" or "nef" or "nrw" or "cr2" or "cr3" or "crw" or "arw" or "srf" or "sr2" or "orf" or "rw2" or "pef"
                or "srw" or "3fr" or "iiq" or "erf" or "mos" or "mef" or "x3f" => "Raw Image Extension",
            _ => null,
        };
        return extension is null
            ? $"Windows has no decoder for .{ext} images."
            : $"Windows has no decoder for .{ext} images: install the {extension} from the Microsoft Store, then press F5.";
    }

    /// <summary>Applies the EXIF orientation (photos from phones), which WIC leaves to the caller.</summary>
    private static BitmapSource Oriented(BitmapFrame frame)
    {
        ushort orientation = 1;
        try
        {
            if (frame.Metadata is BitmapMetadata meta)
            {
                foreach (var q in new[] { "System.Photo.Orientation", "/app1/ifd/{ushort=274}" })
                {
                    if (meta.ContainsQuery(q) && meta.GetQuery(q) is ushort o) { orientation = o; break; }
                }
            }
        }
        catch (NotSupportedException) { }
        return Orient(frame, orientation);
    }

    /// <summary>A bitmap turned and/or mirrored as an EXIF orientation (1–8) says.</summary>
    internal static BitmapSource Orient(BitmapSource frame, int orientation)
    {
        Transform? t = orientation switch
        {
            2 => new ScaleTransform(-1, 1),
            3 => new RotateTransform(180),
            4 => new ScaleTransform(1, -1),
            5 => new TransformGroup { Children = { new ScaleTransform(-1, 1), new RotateTransform(270) } },
            6 => new RotateTransform(90),
            7 => new TransformGroup { Children = { new ScaleTransform(-1, 1), new RotateTransform(90) } },
            8 => new RotateTransform(270),
            _ => null,
        };
        return t is null ? frame : new TransformedBitmap(frame, t);
    }

    private static string Hash(string s) =>
        Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(s.ToLowerInvariant())))[..16];
}
