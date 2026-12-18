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
                var file = Local(path);
                if (raw == "preview")
                {
                    // A camera raw (#166): its embedded JPEG; a file without one this reader knows (X3F) goes to
                    // Windows' raw codec when there is one, so the reply is the full resolution (#167).
                    var p = Preview(file);
                    tcs.SetResult(p is null
                        ? new { path = Decode(file, jpeg: true), full = true, fullAvailable = true }
                        : new { path = p.Value.Path, width = p.Value.Width, height = p.Value.Height, full = false, fullAvailable = CanDecode(file) });
                    return;
                }
                if (raw == "full")
                {
                    // The raw decoded by Windows (the Raw Image Extension, #167).
                    tcs.SetResult(new { path = Decode(file, jpeg: true), full = true, fullAvailable = true });
                    return;
                }
                tcs.SetResult(new { path = decode ? Decode(file) : file });
            }
            catch (Exception ex) { tcs.SetException(ex); }
        });
        return tcs.Task;
    }

    /// <summary>The path itself for a file on disk; an extracted copy for an entry of a zip archive.</summary>
    internal static string Local(string path)
    {
        if (!ArchivePath.TrySplit(path, out var zip, out var inner) || inner.Length == 0)
        {
            if (!File.Exists(path)) throw new FileNotFoundException("Not a file: " + path);
            return path;
        }
        var zipInfo = new FileInfo(zip);
        var dir = Path.Combine(TempRoot, "view", Hash($"{zip}|{zipInfo.Length}|{zipInfo.LastWriteTimeUtc.Ticks}"));
        var target = ArchivePath.SafeJoin(dir, ArchivePath.Inner(inner));
        if (File.Exists(target)) return target;
        using var za = Archive.OpenRead(zip);
        var name = ArchivePath.Inner(inner);
        var entry = za.Entries.FirstOrDefault(e => string.Equals(e.FullName.Replace('\\', '/'), name, StringComparison.OrdinalIgnoreCase))
            ?? throw new FileNotFoundException("Not a file: " + path);
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var part = target + ".part";
        using (var src = entry.Open())
        using (var dst = File.Create(part))
            src.CopyTo(dst);
        File.Move(part, target, overwrite: true);
        ArchivePath.WriteMotw(target, ArchivePath.ReadMotw(zip));
        return target;
    }

    /// <summary>Decodes the first frame with WIC and writes it as PNG (cached).</summary>
    /// <summary>
    /// Decodes the first frame with WIC and writes it as PNG (cached), or as JPEG (quality 95) for a camera raw's
    /// full resolution (#167): a 40-megapixel PNG takes seconds to write and is large.
    /// </summary>
    private static string Decode(string file, bool jpeg = false)
    {
        var info = new FileInfo(file);
        var output = Path.Combine(TempRoot, "decoded", Hash($"{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}") + (jpeg ? "-full.jpg" : ".png"));
        if (File.Exists(output)) return output;
        BitmapSource frame;
        using (var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            BitmapDecoder decoder;
            try { decoder = BitmapDecoder.Create(s, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad); }
            catch (Exception ex) when (NoCodec(ex)) { throw new NotSupportedException(NoCodecMessage(file), ex); }
            if (decoder.Frames.Count == 0) throw new InvalidOperationException("No image in " + file);
            frame = Oriented(decoder.Frames[0]);
        }
        var longest = Math.Max(frame.PixelWidth, frame.PixelHeight);
        if (longest > MaxSide)
        {
            var scale = (double)MaxSide / longest;
            frame = new TransformedBitmap(frame, new ScaleTransform(scale, scale));
        }
        Directory.CreateDirectory(Path.GetDirectoryName(output)!);
        BitmapEncoder encoder = jpeg ? new JpegBitmapEncoder { QualityLevel = 95 } : new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(frame));
        var part = output + ".part";
        using (var o = File.Create(part)) encoder.Save(o);
        File.Move(part, output, overwrite: true);
        return output;
    }

    private static readonly ConcurrentDictionary<string, bool> Codecs = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Whether WIC can decode the file's format (the Raw Image Extension for raws, #167): tried once per extension
    /// per process. A broken file says nothing about the codec, so it is not remembered.
    /// </summary>
    internal static bool CanDecode(string file)
    {
        var ext = Path.GetExtension(file);
        if (Codecs.TryGetValue(ext, out var known)) return known;
        try
        {
            using var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            _ = BitmapDecoder.Create(s, BitmapCreateOptions.DelayCreation, BitmapCacheOption.None).Frames.Count;
            return Codecs[ext] = true;
        }
        catch (Exception ex) when (NoCodec(ex)) { return Codecs[ext] = false; }
        catch (Exception) { return true; }
    }

    /// <summary>The photo's EXIF for the viewer's info panel (#167), on the media thread (WIC is STA here).</summary>
    public Task<object> Info(string path)
    {
        var tcs = new TaskCompletionSource<object>(TaskCreationOptions.RunContinuationsAsynchronously);
        _work.Add(() =>
        {
            try { tcs.SetResult(Exif.ToReply(Exif.Read(Local(path)))); }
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
    private static bool NoCodec(Exception ex) =>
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
    private static BitmapSource Orient(BitmapSource frame, int orientation)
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
