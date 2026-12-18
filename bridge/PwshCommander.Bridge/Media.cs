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
    public Task<object> Get(string path, bool decode)
    {
        var tcs = new TaskCompletionSource<object>(TaskCreationOptions.RunContinuationsAsynchronously);
        _work.Add(() =>
        {
            try
            {
                var file = Local(path);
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
    private static string Decode(string file)
    {
        var info = new FileInfo(file);
        var png = Path.Combine(TempRoot, "decoded", Hash($"{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}") + ".png");
        if (File.Exists(png)) return png;
        BitmapSource frame;
        using (var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            var decoder = BitmapDecoder.Create(s, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
            if (decoder.Frames.Count == 0) throw new InvalidOperationException("No image in " + file);
            frame = Oriented(decoder.Frames[0]);
        }
        var longest = Math.Max(frame.PixelWidth, frame.PixelHeight);
        if (longest > MaxSide)
        {
            var scale = (double)MaxSide / longest;
            frame = new TransformedBitmap(frame, new ScaleTransform(scale, scale));
        }
        Directory.CreateDirectory(Path.GetDirectoryName(png)!);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(frame));
        var part = png + ".part";
        using (var o = File.Create(part)) encoder.Save(o);
        File.Move(part, png, overwrite: true);
        return png;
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
