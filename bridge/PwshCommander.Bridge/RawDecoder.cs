// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Runtime.InteropServices;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace PwshCommander.Bridge;

/// <summary>
/// A camera raw decoded by the Raw Image Extension's WIC decoder by name (#167). WPF's BitmapDecoder picks a codec by
/// itself, and for DNG that is Windows' old built-in "DNG Decoder", which gives only the embedded preview of linear
/// DNGs (Lightroom's HDR and panorama merges: 160 × 120 for an 11648 × 8736 photo). Runs on the media STA thread.
/// </summary>
internal static class RawDecoder
{
    /// <summary>"Microsoft Raw Image Decoder", from the Raw Image Extension (Microsoft Store).</summary>
    private static readonly Guid Clsid = new("41945702-8302-44a6-9445-ac98e8afa086");
    private static readonly Guid FactoryClsid = new("317d06e8-5f24-433d-bdf7-79ce68d8abc2");
    private static readonly Guid Bgr24 = new("6fddc324-4e03-4bfe-b185-3d77768dc90c");
    private static bool? _available;

    /// <summary>Whether the Raw Image Extension's decoder is installed (asked once per process).</summary>
    public static bool Available
    {
        get
        {
            if (_available is { } known) return known;
            try
            {
                var factory = Factory();
                try { Marshal.ReleaseComObject(Create(factory)); _available = true; }
                finally { Marshal.ReleaseComObject(factory); }
            }
            catch (Exception) { _available = false; }
            return _available.Value;
        }
    }

    private static IWICImagingFactory Factory() => (IWICImagingFactory)Activator.CreateInstance(Type.GetTypeFromCLSID(FactoryClsid, true)!)!;

    /// <summary>
    /// The decoder through WIC's component registry: the extension is a packaged (Store) codec, which CoCreateInstance
    /// by its CLSID does not find from an unpackaged process, while WIC does.
    /// </summary>
    private static IWICBitmapDecoder Create(IWICImagingFactory factory)
    {
        var clsid = Clsid;
        factory.CreateComponentInfo(ref clsid, out var info);
        try
        {
            ((IWICBitmapDecoderInfo)info).CreateInstance(out var decoder);
            return decoder;
        }
        finally { Marshal.ReleaseComObject(info); }
    }

    /// <summary>The raw's own size as the decoder gives it (not turned), without decoding the pixels.</summary>
    public static (int Width, int Height) Size(string path)
    {
        var factory = Factory();
        var objects = new List<object> { factory };
        try
        {
            var decoder = Create(factory);
            objects.Add(decoder);
            factory.CreateStream(out var stream);
            objects.Add(stream);
            stream.InitializeFromFilename(path, 0x80000000);
            decoder.Initialize(stream, 0);
            decoder.GetFrame(0, out var frame);
            objects.Add(frame);
            frame.GetSize(out var w, out var h);
            return ((int)w, (int)h);
        }
        finally
        {
            for (var i = objects.Count - 1; i >= 0; i--) Marshal.ReleaseComObject(objects[i]);
        }
    }

    /// <summary>
    /// The raw's first frame, scaled so its longest side is at most <paramref name="maxSide"/>, with the size the
    /// decoder gave before scaling.
    /// </summary>
    public static (BitmapSource Image, int Width, int Height) Decode(string path, int maxSide)
    {
        var factory = Factory();
        var objects = new List<object> { factory };
        try
        {
            var decoder = Create(factory);
            objects.Add(decoder);
            factory.CreateStream(out var stream);
            objects.Add(stream);
            stream.InitializeFromFilename(path, 0x80000000); // GENERIC_READ
            decoder.Initialize(stream, 0); // WICDecodeMetadataCacheOnDemand
            decoder.GetFrame(0, out var frame);
            objects.Add(frame);
            frame.GetSize(out var w, out var h);
            if (w == 0 || h == 0) throw new InvalidDataException("No image in " + path);
            var (fullW, fullH) = ((int)w, (int)h);
            IWICBitmapSource source = frame;
            var longest = Math.Max(w, h);
            if (longest > maxSide)
            {
                var scale = (double)maxSide / longest;
                w = Math.Max(1, (uint)Math.Round(w * scale));
                h = Math.Max(1, (uint)Math.Round(h * scale));
                factory.CreateBitmapScaler(out var scaler);
                objects.Add(scaler);
                scaler.Initialize(frame, w, h, 3); // WICBitmapInterpolationModeFant
                source = scaler;
            }
            factory.CreateFormatConverter(out var converter);
            objects.Add(converter);
            var format = Bgr24;
            converter.Initialize(source, ref format, 0, IntPtr.Zero, 0, 0);
            var stride = checked((int)((w * 3 + 3) & ~3u));
            var pixels = new byte[checked(stride * (long)h)];
            var handle = GCHandle.Alloc(pixels, GCHandleType.Pinned);
            try { converter.CopyPixels(IntPtr.Zero, (uint)stride, (uint)pixels.Length, handle.AddrOfPinnedObject()); }
            finally { handle.Free(); }
            var bitmap = BitmapSource.Create((int)w, (int)h, 96, 96, PixelFormats.Bgr24, null, pixels, stride);
            bitmap.Freeze();
            return (bitmap, fullW, fullH);
        }
        finally
        {
            for (var i = objects.Count - 1; i >= 0; i--) Marshal.ReleaseComObject(objects[i]);
        }
    }

    // WIC's interfaces, only as far as used; every vtable slot before the last one used is declared.

    [ComImport, Guid("ec5ec8a9-c395-4314-9c77-54d7a935ff70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICImagingFactory
    {
        void CreateDecoderFromFilename();
        void CreateDecoderFromStream();
        void CreateDecoderFromFileHandle();
        void CreateComponentInfo(ref Guid clsid, [MarshalAs(UnmanagedType.IUnknown)] out object info);
        void CreateDecoder();
        void CreateEncoder();
        void CreatePalette();
        void CreateFormatConverter(out IWICFormatConverter converter);
        void CreateBitmapScaler(out IWICBitmapScaler scaler);
        void CreateBitmapClipper();
        void CreateBitmapFlipRotator();
        void CreateStream(out IWICStream stream);
    }

    /// <summary>IWICComponentInfo, IWICBitmapCodecInfo and IWICBitmapDecoderInfo's methods, flattened.</summary>
    [ComImport, Guid("D8CD007F-D08F-4191-9BFC-236EA7F0E4B5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICBitmapDecoderInfo
    {
        void GetComponentType();
        void GetCLSID();
        void GetSigningStatus();
        void GetAuthor();
        void GetVendorGUID();
        void GetVersion();
        void GetSpecVersion();
        void GetFriendlyName();
        void GetContainerFormat();
        void GetPixelFormats();
        void GetColorManagementVersion();
        void GetDeviceManufacturer();
        void GetDeviceModels();
        void GetMimeTypes();
        void GetFileExtensions();
        void DoesSupportAnimation();
        void DoesSupportChromakey();
        void DoesSupportLossless();
        void DoesSupportMultiframe();
        void MatchesMimeType();
        void GetPatterns();
        void MatchesPattern();
        void CreateInstance(out IWICBitmapDecoder decoder);
    }

    [ComImport, Guid("9EDDE9E7-8DEE-47ea-99DF-E6FAF2ED44BF"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICBitmapDecoder
    {
        void QueryCapability();
        void Initialize(IWICStream stream, int cacheOptions);
        void GetContainerFormat();
        void GetDecoderInfo();
        void CopyPalette();
        void GetMetadataQueryReader();
        void GetPreview();
        void GetColorContexts();
        void GetThumbnail();
        void GetFrameCount(out uint count);
        void GetFrame(uint index, out IWICBitmapFrameDecode frame);
    }

    [ComImport, Guid("00000120-a8f2-4877-ba0a-fd2b6645fb94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICBitmapSource
    {
        void GetSize(out uint width, out uint height);
        void GetPixelFormat(out Guid format);
        void GetResolution(out double x, out double y);
        void CopyPalette(IntPtr palette);
        void CopyPixels(IntPtr rect, uint stride, uint size, IntPtr buffer);
    }

    [ComImport, Guid("3B16811B-6A43-4ec9-A813-3D930C13B940"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICBitmapFrameDecode : IWICBitmapSource
    {
        new void GetSize(out uint width, out uint height);
        new void GetPixelFormat(out Guid format);
        new void GetResolution(out double x, out double y);
        new void CopyPalette(IntPtr palette);
        new void CopyPixels(IntPtr rect, uint stride, uint size, IntPtr buffer);
    }

    [ComImport, Guid("00000302-a8f2-4877-ba0a-fd2b6645fb94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICBitmapScaler : IWICBitmapSource
    {
        new void GetSize(out uint width, out uint height);
        new void GetPixelFormat(out Guid format);
        new void GetResolution(out double x, out double y);
        new void CopyPalette(IntPtr palette);
        new void CopyPixels(IntPtr rect, uint stride, uint size, IntPtr buffer);
        void Initialize(IWICBitmapSource source, uint width, uint height, int mode);
    }

    [ComImport, Guid("00000301-a8f2-4877-ba0a-fd2b6645fb94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICFormatConverter : IWICBitmapSource
    {
        new void GetSize(out uint width, out uint height);
        new void GetPixelFormat(out Guid format);
        new void GetResolution(out double x, out double y);
        new void CopyPalette(IntPtr palette);
        new void CopyPixels(IntPtr rect, uint stride, uint size, IntPtr buffer);
        void Initialize(IWICBitmapSource source, ref Guid format, int dither, IntPtr palette, double alpha, int paletteType);
    }

    [ComImport, Guid("135FF860-22B7-4ddf-B0F6-218F4F299A43"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IWICStream
    {
        void Read();
        void Write();
        void Seek();
        void SetSize();
        void CopyTo();
        void Commit();
        void Revert();
        void LockRegion();
        void UnlockRegion();
        void Stat();
        void Clone();
        void InitializeFromIStream();
        void InitializeFromFilename([MarshalAs(UnmanagedType.LPWStr)] string path, uint access);
    }
}
