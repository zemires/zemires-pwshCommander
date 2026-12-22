// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// Thumbnails for the gallery view (#163): PNG files under %TEMP%\pwshCommander\thumbs, served to the page through
/// pcmedia:. A file's comes from Windows' thumbnail cache and handlers (IShellItemImageFactory: image previews, video
/// frames, PDFs… with the codecs the user installed); a file without one, and kind "ext"/"dir", gets its type's
/// large shell icon (the jumbo image list), shared per extension. Image entries of zip archives are extracted first
/// (as the media viewer does). Runs on two STA threads of its own, so it never blocks the prompt or the listings.
/// Cached on disk by path, size, time and size bucket; files unused for 30 days are removed.
/// </summary>
internal sealed class Thumbs
{
    private static readonly string Root = Path.Combine(Path.GetTempPath(), "pwshCommander", "thumbs");
    /// <summary>Thumbnail sizes the page asks for (lib/thumbs.ts BUCKETS); others are refused.</summary>
    public static readonly int[] Buckets = [64, 96, 128, 192, 256, 384, 512];
    private const int Workers = 2;

    /// <summary>Files whose icon is their own (lib/icons.ts OWN_ICON), so not shared per extension.</summary>
    private static readonly HashSet<string> OwnIcon = new(StringComparer.OrdinalIgnoreCase)
        { ".exe", ".ico", ".lnk", ".url", ".cur", ".ani", ".msc", ".cpl", ".scr", ".appref-ms", ".website" };

    /// <summary>Zip entries worth extracting for a preview.</summary>
    private static readonly HashSet<string> ZipImages = new(StringComparer.OrdinalIgnoreCase)
        { ".png", ".jpg", ".jpeg", ".jfif", ".gif", ".bmp", ".webp", ".avif", ".tif", ".tiff", ".heic", ".heif", ".hif", ".jxr", ".ico" };

    private readonly BlockingCollection<Action> _work = new();
    /// <summary>Icon PNGs by "ext|bucket" (and "dir|bucket"), shared by every file of that type.</summary>
    private readonly ConcurrentDictionary<string, string?> _icons = new(StringComparer.OrdinalIgnoreCase);

    public Thumbs()
    {
        for (var i = 0; i < Workers; i++)
        {
            var t = new Thread(() =>
            {
                foreach (var job in _work.GetConsumingEnumerable())
                {
                    try { job(); } catch { /* each job settles its own task */ }
                }
            })
            { IsBackground = true, Name = $"pwshCommander thumbnails {i + 1}" };
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
        }
        Task.Run(Prune);
    }

    /// <summary>The nearest bucket at or above size (the largest when above all).</summary>
    public static int Bucket(int size) => Buckets.FirstOrDefault(b => b >= size, Buckets[^1]);

    /// <summary>
    /// items: [{ path, kind }], kind "file" (the item's thumbnail, else its icon), "ext" (the icon of files named
    /// like path; nothing is read) or "dir" (the folder icon). Returns one PNG path per item, in order (null = none),
    /// and `pending`: the indexes whose thumbnail Windows is still making (a OneDrive file not on this device: its
    /// thumbnail comes from the cloud). Those get their type's icon now; asked again shortly, they get the picture.
    /// </summary>
    public Task<object> Get(JsonElement items, int size)
    {
        var bucket = Bucket(size);
        var reqs = items.EnumerateArray()
            .Select(e => (path: e.GetProperty("path").GetString() ?? "", kind: e.TryGetProperty("kind", out var k) ? k.GetString() ?? "file" : "file"))
            .ToList();
        var tasks = reqs.Select(r =>
        {
            var tcs = new TaskCompletionSource<(string? png, bool pending)>(TaskCreationOptions.RunContinuationsAsynchronously);
            _work.Add(() =>
            {
                try
                {
                    var png = One(r.path, r.kind, bucket, out var pending);
                    tcs.SetResult((png, pending));
                }
                catch { tcs.SetResult((null, false)); }
            });
            return tcs.Task;
        }).ToArray();
        return Task.WhenAll(tasks).ContinueWith(t => (object)new
        {
            thumbs = t.Result.Select(r => r.png).ToArray(),
            size = bucket,
            pending = t.Result.Select((r, i) => (r.pending, i)).Where(x => x.pending).Select(x => x.i).ToArray(),
        }, TaskScheduler.Default);
    }

    /// <summary>WTS_E_EXTRACTIONPENDING: the thumbnail is being made (fetched from the cloud); ask again later.</summary>
    private const int ExtractionPending = unchecked((int)0x8004B205);

    private string? One(string path, string kind, int bucket, out bool pending)
    {
        pending = false;
        if (kind == "dir") return Icon("dir", bucket);
        if (kind == "ext") return Icon(Path.GetExtension(path), bucket);
        var ext = Path.GetExtension(path);
        var file = path;
        if (ArchivePath.TrySplit(path, out _, out var inner) && inner.Length > 0)
        {
            if (!ZipImages.Contains(ext)) return Icon(ext, bucket);
            file = Media.Local(path);
        }
        FileSystemInfo info = Directory.Exists(file) ? new DirectoryInfo(file) : new FileInfo(file);
        if (!info.Exists) return null;
        if (info is DirectoryInfo) return Icon("dir", bucket);
        var len = ((FileInfo)info).Length;
        var png = Path.Combine(Root, Hash($"{info.FullName}|{len}|{info.LastWriteTimeUtc.Ticks}|{bucket}") + ".png");
        if (Hit(png)) return png;
        // A file whose type has no thumbnail handler gets its type's icon (one PNG per extension), unless the icon is its own.
        var hr = Shell(file, bucket, SIIGBF_THUMBNAILONLY, png);
        if (hr == 0) return png;
        pending = hr == ExtractionPending;
        // (Not of an online-only cloud file: its own icon is in its content, which would be downloaded, #268.)
        if (!pending && OwnIcon.Contains(ext) && !CloudFiles.NeedsDownload((int)info.Attributes) && Shell(file, bucket, SIIGBF_ICONONLY, png) == 0) return png;
        return Icon(ext, bucket);
    }

    /// <summary>A cached PNG exists: used, so its time is renewed (Prune keeps it).</summary>
    private static bool Hit(string png)
    {
        try
        {
            var f = new FileInfo(png);
            if (!f.Exists || f.Length == 0) return false;
            if (DateTime.UtcNow - f.LastWriteTimeUtc > TimeSpan.FromDays(1)) f.LastWriteTimeUtc = DateTime.UtcNow;
            return true;
        }
        catch { return false; }
    }

    /// <summary>The large shell icon of a file type ("" = no extension, "dir" = folder), as a PNG of bucket size.</summary>
    private string? Icon(string ext, int bucket)
    {
        var key = $"{ext.ToLowerInvariant()}|{bucket}";
        if (_icons.TryGetValue(key, out var hit) && (hit is null || File.Exists(hit))) return hit;
        var png = Path.Combine(Root, "icon-" + Hash(key) + ".png");
        string? result = null;
        if (Hit(png)) result = png;
        else
        {
            using var bmp = JumboIcon(ext == "dir" ? "folder" : "file" + ext, ext == "dir", bucket);
            if (bmp is not null && Save(Fit(bmp, bucket), png)) result = png;
        }
        _icons[key] = result;
        return result;
    }

    // --- shell thumbnails (IShellItemImageFactory) ---

    private const int SIIGBF_ICONONLY = 0x4, SIIGBF_THUMBNAILONLY = 0x8;

    [StructLayout(LayoutKind.Sequential)]
    private struct SIZE { public int cx, cy; }

    [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItemImageFactory
    {
        [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory? ppv);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr h);

    /// <summary>
    /// Writes the shell's image of file (flags: thumbnail only, or icon only) as a PNG: 0 when written, else the
    /// failure's HRESULT (ExtractionPending while Windows still makes it), -1 for any other failure.
    /// </summary>
    private static int Shell(string file, int bucket, int flags, string png)
    {
        var iid = typeof(IShellItemImageFactory).GUID;
        if (SHCreateItemFromParsingName(file, IntPtr.Zero, ref iid, out var factory) != 0 || factory is null) return -1;
        try
        {
            var hr = factory.GetImage(new SIZE { cx = bucket, cy = bucket }, flags, out var hbmp);
            if (hr != 0 || hbmp == IntPtr.Zero) return hr != 0 ? hr : -1;
            try
            {
                using var bmp = FromHBitmap(hbmp);
                return bmp is not null && Save(bmp, png) ? 0 : -1;
            }
            finally { DeleteObject(hbmp); }
        }
        finally { Marshal.ReleaseComObject(factory); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAP
    {
        public int bmType, bmWidth, bmHeight, bmWidthBytes;
        public ushort bmPlanes, bmBitsPixel;
        public IntPtr bmBits;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth, biHeight;
        public ushort biPlanes, biBitCount;
        public uint biCompression, biSizeImage;
        public int biXPelsPerMeter, biYPelsPerMeter;
        public uint biClrUsed, biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DIBSECTION
    {
        public BITMAP dsBm;
        public BITMAPINFOHEADER dsBmih;
        public uint dsBitfields0, dsBitfields1, dsBitfields2;
        public IntPtr dshSection;
        public uint dsOffset;
    }

    [DllImport("gdi32.dll", EntryPoint = "GetObjectW")]
    private static extern int GetObject(IntPtr h, int size, out DIBSECTION ds);

    /// <summary>
    /// The shell's HBITMAP as a bitmap with its alpha (Image.FromHbitmap drops it): a 32-bit DIB section is copied
    /// as it is; one whose alpha is all 0 is opaque (thumbnails without alpha). The shell's bitmaps hold their rows
    /// top-down although their header's height is positive (bottom-up): flipping by the header turned every
    /// thumbnail upside down.
    /// </summary>
    private static Bitmap? FromHBitmap(IntPtr hbmp)
    {
        var size = Marshal.SizeOf<DIBSECTION>();
        if (GetObject(hbmp, size, out var ds) != size || ds.dsBm.bmBitsPixel != 32 || ds.dsBm.bmBits == IntPtr.Zero)
            return Image.FromHbitmap(hbmp);
        int w = ds.dsBm.bmWidth, h = Math.Abs(ds.dsBm.bmHeight), stride = ds.dsBm.bmWidthBytes;
        if (w <= 0 || h <= 0) return null;
        var pixels = new byte[stride * h];
        Marshal.Copy(ds.dsBm.bmBits, pixels, 0, pixels.Length);
        var opaque = true;
        for (var i = 3; i < pixels.Length; i += 4)
        {
            if (pixels[i] != 0) { opaque = false; break; }
        }
        if (opaque)
        {
            for (var i = 3; i < pixels.Length; i += 4) pixels[i] = 255;
        }
        var bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
        var data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppPArgb);
        try
        {
            for (var y = 0; y < h; y++)
            {
                Marshal.Copy(pixels, y * stride, data.Scan0 + y * data.Stride, Math.Min(stride, data.Stride));
            }
        }
        finally { bmp.UnlockBits(data); }
        return bmp;
    }

    // --- large icons by type (the system image list) ---

    private const uint SHGFI_SYSICONINDEX = 0x4000, SHGFI_USEFILEATTRIBUTES = 0x10;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_NORMAL = 0x80;
    private const int SHIL_EXTRALARGE = 2, SHIL_JUMBO = 4;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHFILEINFO
    {
        public IntPtr hIcon;
        public int iIcon;
        public uint dwAttributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szDisplayName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)] public string szTypeName;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SHGetFileInfoW(string path, uint attrs, ref SHFILEINFO info, uint size, uint flags);

    [DllImport("shell32.dll", EntryPoint = "#727")]
    private static extern int SHGetImageList(int list, ref Guid riid, out IntPtr himl);

    [DllImport("comctl32.dll")]
    private static extern IntPtr ImageList_GetIcon(IntPtr himl, int i, uint flags);

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private static readonly Guid IID_IImageList = new("46EB5926-582E-4017-9FDF-E8998DAA0950");

    /// <summary>The icon of files named like name (nothing is read), 256 px (48 px for small buckets).</summary>
    private static Bitmap? JumboIcon(string name, bool dir, int bucket)
    {
        var info = new SHFILEINFO();
        if (SHGetFileInfoW(name, dir ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL, ref info, (uint)Marshal.SizeOf<SHFILEINFO>(), SHGFI_SYSICONINDEX | SHGFI_USEFILEATTRIBUTES) == IntPtr.Zero)
            return null;
        var iid = IID_IImageList;
        if (SHGetImageList(bucket <= 64 ? SHIL_EXTRALARGE : SHIL_JUMBO, ref iid, out var himl) != 0 || himl == IntPtr.Zero) return null;
        var hicon = ImageList_GetIcon(himl, info.iIcon, 1 /* ILD_TRANSPARENT */);
        if (hicon == IntPtr.Zero) return null;
        try
        {
            using var icon = System.Drawing.Icon.FromHandle(hicon);
            var bmp = icon.ToBitmap();
            return Trimmed(bmp);
        }
        finally { DestroyIcon(hicon); }
    }

    /// <summary>
    /// A type with no 256 px icon comes as its 48 px one in the corner of a 256 px square: cut to what has pixels, so
    /// it scales up instead of showing small.
    /// </summary>
    private static Bitmap Trimmed(Bitmap bmp)
    {
        int maxX = -1, maxY = -1;
        for (var y = 0; y < bmp.Height; y++)
        {
            for (var x = 0; x < bmp.Width; x++)
            {
                if (bmp.GetPixel(x, y).A == 0) continue;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
        var side = Math.Max(maxX, maxY) + 1;
        return side > 0 && side * 2 <= bmp.Width ? Crop(bmp, side) : bmp;
    }

    private static Bitmap Crop(Bitmap bmp, int side)
    {
        var c = bmp.Clone(new Rectangle(0, 0, side, side), PixelFormat.Format32bppArgb);
        bmp.Dispose();
        return c;
    }

    /// <summary>The bitmap scaled to fit a bucket-sized square (aspect kept).</summary>
    private static Bitmap Fit(Bitmap bmp, int bucket)
    {
        if (bmp.Width == bucket && bmp.Height == bucket) return bmp;
        var scale = (double)bucket / Math.Max(bmp.Width, bmp.Height);
        int w = Math.Max(1, (int)Math.Round(bmp.Width * scale)), h = Math.Max(1, (int)Math.Round(bmp.Height * scale));
        var o = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(o))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.DrawImage(bmp, 0, 0, w, h);
        }
        bmp.Dispose();
        return o;
    }

    private static bool Save(Bitmap bmp, string png)
    {
        try
        {
            Directory.CreateDirectory(Root);
            var part = png + "." + Environment.ProcessId + ".part";
            bmp.Save(part, ImageFormat.Png);
            File.Move(part, png, overwrite: true);
            return true;
        }
        catch { return false; }
        finally { bmp.Dispose(); }
    }

    /// <summary>Removes thumbnails unused for 30 days (Hit renews a used one's time daily).</summary>
    private static void Prune()
    {
        try
        {
            if (!Directory.Exists(Root)) return;
            var old = DateTime.UtcNow - TimeSpan.FromDays(30);
            foreach (var f in new DirectoryInfo(Root).EnumerateFiles())
            {
                try
                {
                    if (f.LastWriteTimeUtc < old) f.Delete();
                }
                catch { }
            }
        }
        catch { }
    }

    /// <summary>Bumped when the PNGs come out differently, so older cached ones are not used (and age out).</summary>
    private const string CacheVersion = "2";

    private static string Hash(string s) =>
        Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(CacheVersion + "|" + s.ToLowerInvariant())))[..20];
}
