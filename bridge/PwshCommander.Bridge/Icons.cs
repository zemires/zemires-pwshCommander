// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// Windows shell icons (SHGetFileInfo) as PNG data URLs. Runs on one dedicated STA thread, as the
/// shell expects COM to be initialised, so extraction never blocks the prompt or the listing pool.
/// </summary>
internal sealed class Icons
{
    private const uint SHGFI_ICON = 0x100, SHGFI_LARGEICON = 0x0, SHGFI_USEFILEATTRIBUTES = 0x10;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_NORMAL = 0x80;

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

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private readonly BlockingCollection<Action> _work = new();
    private readonly ConcurrentDictionary<string, string> _cache = new(StringComparer.OrdinalIgnoreCase);

    public Icons()
    {
        var t = new Thread(() =>
        {
            foreach (var job in _work.GetConsumingEnumerable()) job();
        })
        { IsBackground = true, Name = "pwshCommander icons" };
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
    }

    /// <summary>
    /// items: [{ key, path, kind }] where kind is "ext" (any file with that extension), "dir" (generic folder)
    /// or "path" (the item's own icon: exe, lnk, customised folders). Returns key → data URL ("" = none).
    /// </summary>
    public Task<Dictionary<string, string>> Get(JsonElement items)
    {
        var reqs = items.EnumerateArray()
            .Select(e => (key: e.GetProperty("key").GetString() ?? "", path: e.GetProperty("path").GetString() ?? "", kind: e.GetProperty("kind").GetString() ?? "path"))
            .ToList();
        var tcs = new TaskCompletionSource<Dictionary<string, string>>(TaskCreationOptions.RunContinuationsAsynchronously);
        _work.Add(() =>
        {
            var result = new Dictionary<string, string>();
            foreach (var (key, path, kind) in reqs)
            {
                // A file's own icon is in its content: an online-only cloud file gets its type's instead of being
                // downloaded (#268), not kept here, so its own can come once it is on the device.
                if (kind == "path" && CloudFiles.IsOnlineOnlyFile(path))
                {
                    result[key] = Extract(path, "ext");
                    continue;
                }
                if (!_cache.TryGetValue(key, out var url))
                {
                    url = Extract(path, kind);
                    _cache[key] = url;
                }
                result[key] = url;
            }
            tcs.SetResult(result);
        });
        return tcs.Task;
    }

    private static string Extract(string path, string kind)
    {
        var info = new SHFILEINFO();
        uint flags = SHGFI_ICON | SHGFI_LARGEICON, attrs = 0;
        var target = path;
        if (kind == "ext")
        {
            // Never touches the disk: the shell answers for "any file named like this".
            flags |= SHGFI_USEFILEATTRIBUTES;
            attrs = FILE_ATTRIBUTE_NORMAL;
            target = "file" + Path.GetExtension(path);
        }
        else if (kind == "dir")
        {
            flags |= SHGFI_USEFILEATTRIBUTES;
            attrs = FILE_ATTRIBUTE_DIRECTORY;
            target = "folder";
        }
        try
        {
            if (SHGetFileInfoW(target, attrs, ref info, (uint)Marshal.SizeOf<SHFILEINFO>(), flags) == IntPtr.Zero || info.hIcon == IntPtr.Zero)
                return "";
            try
            {
                using var icon = Icon.FromHandle(info.hIcon);
                using var bmp = icon.ToBitmap();
                using var ms = new MemoryStream();
                bmp.Save(ms, ImageFormat.Png);
                return "data:image/png;base64," + Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
            }
            finally
            {
                DestroyIcon(info.hIcon);
            }
        }
        catch
        {
            return "";
        }
    }
}
