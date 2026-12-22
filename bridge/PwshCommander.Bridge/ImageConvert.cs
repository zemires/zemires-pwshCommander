// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Management.Automation;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace PwshCommander.Bridge;

/// <summary>One image Convert-PcImage wrote, skipped, or (with -WhatIf) would write.</summary>
public sealed class PcImageResult
{
    /// <summary>
    /// Converted, Replaced (-ReplaceOriginal: the original in the Recycle Bin), Skipped (the target exists and the answer
    /// was Skip), Larger (-SkipLarger, -ReplaceOriginal: not written) or WhatIf.
    /// </summary>
    public string Status { get; init; } = "";
    public string Source { get; init; } = "";
    /// <summary>The image written (or that would be).</summary>
    public string Path { get; init; } = "";
    public string Format { get; init; } = "";
    public int SourceWidth { get; init; }
    public int SourceHeight { get; init; }
    public long SourceLength { get; init; }
    public int Width { get; init; }
    public int Height { get; init; }
    /// <summary>The size written; null when nothing was.</summary>
    public long? Length { get; init; }
    /// <summary>WIC, or ffmpeg when it decoded or encoded the image.</summary>
    public string Engine { get; init; } = "";
    /// <summary>What the user should know: transparency flattened, first frame only, metadata left out…</summary>
    public string Note { get; init; } = "";
    public string Name => System.IO.Path.GetFileName(Path);
    public override string ToString() => $"{Status} {Path}";
}

/// <summary>
/// The size an image gets: a scale (<c>-Scale</c> in percent), a longest side, or a width and/or height fitted
/// (Contain), filled and cropped in the middle (Cover) or stretched. Without <c>-Upscale</c> nothing grows. Pure, for
/// the tests.
/// </summary>
public static class ImageGeometry
{
    /// <summary>The scaled size before a crop, and the final size (equal unless Cover crops).</summary>
    public static (int ScaledWidth, int ScaledHeight, int Width, int Height) Plan(
        int width, int height, double scale, int maxSide, int boxWidth, int boxHeight, string fit, bool upscale)
    {
        double sx = 1, sy = 1;
        if (scale > 0) sx = sy = scale / 100;
        else if (maxSide > 0) sx = sy = (double)maxSide / Math.Max(width, height);
        else if (boxWidth > 0 || boxHeight > 0)
        {
            var fx = boxWidth > 0 ? (double)boxWidth / width : double.NaN;
            var fy = boxHeight > 0 ? (double)boxHeight / height : double.NaN;
            if (double.IsNaN(fx)) fx = fy;
            if (double.IsNaN(fy)) fy = fx;
            if (string.Equals(fit, "Stretch", StringComparison.OrdinalIgnoreCase) && boxWidth > 0 && boxHeight > 0)
            {
                (sx, sy) = (fx, fy);
                if (!upscale) (sx, sy) = (Math.Min(sx, 1), Math.Min(sy, 1));
                var (sw, sh) = Size(width, height, sx, sy);
                return (sw, sh, sw, sh);
            }
            if (string.Equals(fit, "Cover", StringComparison.OrdinalIgnoreCase) && boxWidth > 0 && boxHeight > 0)
            {
                sx = sy = Math.Max(fx, fy);
                if (!upscale) sx = sy = Math.Min(sx, 1);
                var (cw, ch) = Size(width, height, sx, sy);
                return (cw, ch, Math.Min(boxWidth, cw), Math.Min(boxHeight, ch));
            }
            sx = sy = Math.Min(fx, fy);
        }
        if (!upscale) sx = sy = Math.Min(sx, 1);
        var (w, h) = Size(width, height, sx, sy);
        return (w, h, w, h);
    }

    private static (int Width, int Height) Size(int width, int height, double sx, double sy) =>
        (Math.Max(1, (int)Math.Round(width * sx)), Math.Max(1, (int)Math.Round(height * sy)));
}

/// <summary>
/// Converts images with Windows (WIC): turned upright by their EXIF orientation, resized, transparency drawn on a
/// background for formats without it, EXIF/XMP and the colour profile kept where the format holds them, and the
/// file's dates. Formats Windows cannot write (WebP, AVIF) or read are passed through ffmpeg (-FfmpegPath). Existing
/// targets are asked about in the app (-Force: never); a source is never overwritten. Images are converted in
/// parallel; progress and Ctrl+C as for copies. With -WhatIf each image gives a WhatIf row with its planned size.
/// <example>Convert-PcImage *.png -Format Jpeg -Quality 85 -MaxSide 1920 -Destination D:\web</example>
/// </summary>
[Cmdlet(VerbsData.Convert, "PcImage", SupportsShouldProcess = true)]
[OutputType(typeof(PcImageResult))]
public sealed class ConvertPcImageCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName", "Path")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    [ValidateSet("Jpeg", "Png", "Tiff", "Bmp", "Gif", "Heic", "Webp", "Avif", IgnoreCase = true)]
    public string Format { get; set; } = "";

    /// <summary>The folder to write to (created when missing); default: next to each image.</summary>
    [Parameter]
    public string? Destination { get; set; }

    /// <summary>The name without extension; <c>[N]</c> is the image's own name without its extension.</summary>
    [Parameter]
    public string NamePattern { get; set; } = "[N]";

    /// <summary>1–100 for JPEG, WebP and AVIF (default 90, 80, 60); others are lossless or ignore it.</summary>
    [Parameter]
    [ValidateRange(1, 100)]
    public int Quality { get; set; }

    /// <summary>Percent of the (upright) size.</summary>
    [Parameter]
    [ValidateRange(0.1, 1000.0)]
    public double Scale { get; set; }

    [Parameter]
    [ValidateRange(1, 65535)]
    public int MaxSide { get; set; }

    [Parameter]
    [ValidateRange(1, 65535)]
    public int Width { get; set; }

    [Parameter]
    [ValidateRange(1, 65535)]
    public int Height { get; set; }

    /// <summary>With -Width and -Height: fit inside (Contain), fill and crop (Cover), or stretch.</summary>
    [Parameter]
    [ValidateSet("Contain", "Cover", "Stretch", IgnoreCase = true)]
    public string Fit { get; set; } = "Contain";

    /// <summary>Let images grow; without it a target larger than the image keeps the image's size.</summary>
    [Parameter]
    public SwitchParameter Upscale { get; set; }

    /// <summary>What transparency is drawn on for formats without it (JPEG, BMP, HEIC): a colour name or #RRGGBB.</summary>
    [Parameter]
    public string Background { get; set; } = "#FFFFFF";

    /// <summary>Write no EXIF, XMP or colour profile.</summary>
    [Parameter]
    public SwitchParameter StripMetadata { get; set; }

    /// <summary>ffmpeg.exe, for WebP and AVIF, and for images Windows cannot read.</summary>
    [Parameter]
    public string? FfmpegPath { get; set; }

    /// <summary>
    /// JPEG, WebP, AVIF: the highest quality whose file is at most this many bytes (2MB), instead of -Quality (API 1.11).
    /// </summary>
    [Parameter]
    [ValidateRange(1L, long.MaxValue)]
    public long TargetSize { get; set; }

    /// <summary>Write nothing when the result is not smaller than the source: a Larger row instead (API 1.11).</summary>
    [Parameter]
    public SwitchParameter SkipLarger { get; set; }

    /// <summary>PNG: the strongest lossless compression, by ffmpeg (API 1.11).</summary>
    [Parameter]
    public SwitchParameter Optimize { get; set; }

    /// <summary>PNG, GIF: at most this many colours, dithered, by ffmpeg (API 1.11).</summary>
    [Parameter]
    [ValidateRange(2, 256)]
    public int Palette { get; set; }

    /// <summary>
    /// The result takes the image's place (next to it; a new format keeps its own extension) and the image goes to the
    /// Recycle Bin, once the result is written, decodes and is smaller (else a Larger row, the image untouched). Refused
    /// where there is no Recycle Bin (API 1.12).
    /// </summary>
    [Parameter]
    public SwitchParameter ReplaceOriginal { get; set; }

    /// <summary>With -ReplaceOriginal: replace even when the result is not smaller (turning, removing metadata; API 1.16).</summary>
    [Parameter]
    public SwitchParameter AllowLarger { get; set; }

    /// <summary>Turn the (upright) picture clockwise by 90, 180 or 270 degrees (-90 is 270), after -Flip (API 1.16).</summary>
    [Parameter]
    public int Rotate { get; set; }

    /// <summary>Mirror the (upright) picture: Horizontal (left and right) or Vertical (top and bottom), before -Rotate (API 1.16).</summary>
    [Parameter]
    [ValidateSet("Horizontal", "Vertical", IgnoreCase = true)]
    public string? Flip { get; set; }

    [Parameter]
    public SwitchParameter Force { get; set; }

    /// <summary>Shared with the caller (a job): carries -Force, "all" answers and the job's name.</summary>
    [Parameter(DontShow = true)]
    public OverwritePolicy? Policy { get; set; }

    [Parameter]
    [ValidateRange(1, 64)]
    public int ThrottleLimit { get; set; } = Math.Clamp(Environment.ProcessorCount, 1, 8);

    private readonly List<string> _sources = [];
    private readonly CancellationTokenSource _cts = new();
    private Color _background;

    protected override void BeginProcessing()
    {
        var sizes = (Scale > 0 ? 1 : 0) + (MaxSide > 0 ? 1 : 0) + (Width > 0 || Height > 0 ? 1 : 0);
        if (sizes > 1) ThrowTerminatingError(new ErrorRecord(new ArgumentException("Give one of -Scale, -MaxSide, or -Width/-Height."), "PcImageSize", ErrorCategory.InvalidArgument, null));
        if (Rotate % 90 != 0 || Math.Abs(Rotate) > 270)
            ThrowTerminatingError(new ErrorRecord(new ArgumentException($"-Rotate turns by 90, 180 or 270 degrees, not {Rotate}."), "PcImageRotate", ErrorCategory.InvalidArgument, Rotate));
        if (AllowLarger && SkipLarger)
            ThrowTerminatingError(new ErrorRecord(new ArgumentException("Give -SkipLarger or -AllowLarger, not both."), "PcImageLarger", ErrorCategory.InvalidArgument, null));
        try { _background = (Color)ColorConverter.ConvertFromString(Background); }
        catch (Exception ex) when (ex is FormatException or NotSupportedException)
        {
            ThrowTerminatingError(new ErrorRecord(new ArgumentException($"Not a colour: {Background} (a name such as White, or #RRGGBB)."), "PcImageBackground", ErrorCategory.InvalidArgument, Background));
        }
        if (NamePattern.Length == 0 || NamePattern.IndexOfAny(System.IO.Path.GetInvalidFileNameChars()) >= 0)
            ThrowTerminatingError(new ErrorRecord(new ArgumentException($"Not a valid file name pattern: {NamePattern}"), "PcImageName", ErrorCategory.InvalidArgument, NamePattern));
    }

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            try
            {
                var full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(p, out var provider, out _);
                if (provider.Name != "FileSystem") throw new ArgumentException("Convert-PcImage works on files on disk: " + p);
                if (!File.Exists(full)) throw new FileNotFoundException(Directory.Exists(full) ? "Not a file: " + full : "Not found: " + full);
                _sources.Add(full);
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex, "PcImagePath", ErrorCategory.ObjectNotFound, p));
            }
        }
    }

    protected override void StopProcessing() => _cts.Cancel();

    internal static string Extension(string format) => format.ToLowerInvariant() switch
    {
        "jpeg" => "jpg",
        "tiff" => "tif",
        var f => f,
    };

    /// <summary>The extensions a format is written with.</summary>
    private static string[] Spellings(string format) => format switch
    {
        "Jpeg" => ["jpg", "jpeg", "jfif"],
        "Tiff" => ["tif", "tiff"],
        "Heic" => ["heic", "heif", "hif"],
        _ => [Extension(format)],
    };

    protected override void EndProcessing()
    {
        Format = new[] { "Jpeg", "Png", "Tiff", "Bmp", "Gif", "Heic", "Webp", "Avif" }.First(f => string.Equals(f, Format, StringComparison.OrdinalIgnoreCase));
        void Refuse(string message) => ThrowTerminatingError(new ErrorRecord(new ArgumentException(message), "PcImageOption", ErrorCategory.InvalidArgument, null));
        if (TargetSize > 0 && Format is not ("Jpeg" or "Webp" or "Avif")) Refuse("-TargetSize works for JPEG, WebP and AVIF.");
        if (TargetSize > 0 && Quality > 0) Refuse("Give -Quality or -TargetSize, not both.");
        if (Optimize && Format != "Png") Refuse("-Optimize is for PNG.");
        if (Palette > 0 && Format is not ("Png" or "Gif")) Refuse("-Palette is for PNG and GIF.");
        if (Optimize && Palette > 0) Refuse("Give -Optimize or -Palette, not both.");
        if ((Format is "Webp" or "Avif" || Optimize || Palette > 0) && string.IsNullOrEmpty(FfmpegPath))
        {
            var what = Optimize ? "Optimising PNG" : Palette > 0 ? "Reducing colours" : $"Writing {Format} images";
            ThrowTerminatingError(new ErrorRecord(new InvalidOperationException($"{what} needs ffmpeg (-FfmpegPath)."), "PcImageFfmpeg", ErrorCategory.NotInstalled, null));
        }
        var policy = Policy ?? new OverwritePolicy();
        if (Force) policy.Force = true;
        policy.Stopping = () => Stopping;
        if (ReplaceOriginal && !string.IsNullOrEmpty(Destination)) Refuse("-ReplaceOriginal writes each result next to its image: give no -Destination.");
        var sources = new HashSet<string>(_sources, StringComparer.OrdinalIgnoreCase);
        string? dest = null;
        if (!string.IsNullOrEmpty(Destination))
        {
            dest = SessionState.Path.GetUnresolvedProviderPathFromPSPath(Destination, out var provider, out _);
            if (provider.Name != "FileSystem") ThrowTerminatingError(new ErrorRecord(new ArgumentException("The destination must be a folder on disk: " + Destination), "PcImageDestination", ErrorCategory.InvalidArgument, Destination));
            if (File.Exists(dest)) ThrowTerminatingError(new ErrorRecord(new ArgumentException("The destination is a file: " + dest), "PcImageDestination", ErrorCategory.InvalidArgument, Destination));
        }
        var jobs = new List<ImageJob>();
        var targets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var src in _sources)
        {
            if (Stopping) return;
            try
            {
                var name = NamePattern.Replace("[N]", System.IO.Path.GetFileNameWithoutExtension(src), StringComparison.OrdinalIgnoreCase);
                // Replacing in the same format keeps the image's own spelling of the extension (photo.jpeg stays .jpeg).
                var own = System.IO.Path.GetExtension(src).TrimStart('.');
                var ext = ReplaceOriginal && Spellings(Format).Contains(own, StringComparer.OrdinalIgnoreCase) ? own : Extension(Format);
                var target = System.IO.Path.Combine(dest ?? System.IO.Path.GetDirectoryName(src)!, name + "." + ext);
                var itself = string.Equals(target, src, StringComparison.OrdinalIgnoreCase);
                if (itself && !ReplaceOriginal)
                    throw new IOException($"Would replace the image itself: {src} (choose another format, folder or name, or -ReplaceOriginal).");
                if (!targets.Add(target)) throw new IOException($"Another image is already written to {target}.");
                if (ReplaceOriginal)
                {
                    if (!itself && sources.Contains(target)) throw new IOException($"Would write over {System.IO.Path.GetFileName(target)}, which is replaced too: convert them one at a time.");
                    if (MediaReplace.NoRecycleBin(src) is { } why) throw new IOException(why);
                }
                if (!ShouldProcess(target, ReplaceOriginal ? $"Replace {src} by its {Format} (the original to the Recycle Bin)" : $"Convert {src} to {Format}"))
                {
                    jobs.Add(new ImageJob(src, target, true));
                    continue;
                }
                if (Directory.Exists(target)) throw new IOException("A folder has that name: " + target);
                if (!itself && File.Exists(target))
                {
                    var choice = policy.Decide(target, ItemFacts.Of(new FileInfo(src)), ItemFacts.Of(new FileInfo(target)));
                    if (choice == OverwriteChoice.Cancel)
                    {
                        WriteError(new ErrorRecord(new OverwriteCancelledException(), "PcImageCancelled", ErrorCategory.OperationStopped, null));
                        return;
                    }
                    if (choice == OverwriteChoice.Skip)
                    {
                        WriteObject(new PcImageResult { Status = "Skipped", Source = src, Path = target, Format = Format, SourceLength = new FileInfo(src).Length, Note = "exists" });
                        continue;
                    }
                }
                jobs.Add(new ImageJob(src, target, false));
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex, "PcImage", ErrorCategory.WriteError, src));
            }
        }
        if (jobs.Count > 0) Run(jobs);
    }

    private sealed record ImageJob(string Source, string Target, bool PlanOnly);

    internal sealed record Options(
        string Format, int Quality, double Scale, int MaxSide, int Width, int Height, string Fit, bool Upscale,
        Color Background, string BackgroundName, bool Strip, string? Ffmpeg,
        long TargetSize = 0, bool SkipLarger = false, bool Optimize = false, int Palette = 0, bool Replace = false,
        int Rotate = 0, string? Flip = null);

    /// <summary>
    /// Converts on STA threads (WIC through WPF wants them) and reports here, on the pipeline thread, in the order
    /// the images were given.
    /// </summary>
    private void Run(List<ImageJob> jobs)
    {
        var options = new Options(Format, Quality, Scale, MaxSide, Width, Height, Fit, Upscale, _background, Background, StripMetadata, FfmpegPath,
            TargetSize, (SkipLarger || ReplaceOriginal) && !AllowLarger, Optimize, Palette, ReplaceOriginal, ImageOrientation.Normal(Rotate), Flip);
        var queue = new BlockingCollection<(int Index, ImageJob Job)>();
        for (var i = 0; i < jobs.Count; i++) queue.Add((i, jobs[i]));
        queue.CompleteAdding();
        var results = new BlockingCollection<(int Index, ImageJob Job, PcImageResult? Result, Exception? Error)>();
        var token = _cts.Token;
        var alive = Math.Min(ThrottleLimit, jobs.Count);
        for (var i = 0; i < Math.Min(ThrottleLimit, jobs.Count); i++)
        {
            var t = new Thread(() =>
            {
                try
                {
                    foreach (var (index, job) in queue.GetConsumingEnumerable())
                    {
                        if (token.IsCancellationRequested) break;
                        try { results.Add((index, job, ImageConverter.Convert(job.Source, job.Target, job.PlanOnly, options, token), null)); }
                        catch (Exception ex) { results.Add((index, job, null, ex)); }
                    }
                }
                finally
                {
                    if (Interlocked.Decrement(ref alive) == 0) results.CompleteAdding();
                }
            })
            { IsBackground = true, Name = "pwshCommander image" };
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
        }
        var done = 0;
        var clock = Stopwatch.StartNew();
        long last = -1000;
        var plan = jobs.All(j => j.PlanOnly);
        var pending = new Dictionary<int, (ImageJob Job, PcImageResult? Result, Exception? Error)>();
        var next = 0;
        while (!results.IsCompleted)
        {
            if (Stopping)
            {
                _cts.Cancel();
                return;
            }
            if (!results.TryTake(out var item, 100)) continue;
            done++;
            pending[item.Index] = (item.Job, item.Result, item.Error);
            while (pending.Remove(next, out var ready))
            {
                next++;
                if (ready.Error is { } error)
                {
                    if (error is OperationCanceledException) continue;
                    var category = error is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ErrorCategory.WriteError;
                    WriteError(new ErrorRecord(error, "PcImage", category, ready.Job.Source));
                }
                else WriteObject(ready.Result);
            }
            if (!plan && (clock.ElapsedMilliseconds - last >= 200 || done == jobs.Count))
            {
                last = clock.ElapsedMilliseconds;
                WriteProgress(new ProgressRecord(1, "Converting images", $"{done} of {jobs.Count}")
                {
                    CurrentOperation = System.IO.Path.GetFileName(item.Job.Source),
                    PercentComplete = 100 * done / jobs.Count,
                });
            }
        }
        if (!plan) WriteProgress(new ProgressRecord(1, "Converting images", "Done") { RecordType = ProgressRecordType.Completed });
    }

    /// <summary>One image, start to end, on an STA thread.</summary>
    private static class ImageConverter
    {
        private static readonly Guid HeifContainer = new("e1e62521-6787-405b-a339-500715b5763f");

        public static PcImageResult Convert(string src, string target, bool planOnly, Options o, CancellationToken token)
        {
            var notes = new List<string>();
            var engine = "WIC";
            string? decoded = null;
            var temps = new List<string>();
            try
            {
                BitmapFrame frame;
                int frames;
                try { (frame, frames) = Decode(src); }
                catch (Exception ex) when (Media.NoCodec(ex) || ex is FileFormatException)
                {
                    if (string.IsNullOrEmpty(o.Ffmpeg)) throw new NotSupportedException(Media.NoCodecMessage(src) + " Or install ffmpeg, which reads it.", ex);
                    decoded = TempName(target, ".png");
                    temps.Add(decoded);
                    Ffmpeg(o.Ffmpeg, ["-i", src, "-frames:v", "1", decoded], token);
                    (frame, frames) = Decode(decoded);
                    engine = "ffmpeg";
                    notes.Add("read by ffmpeg, without metadata");
                }
                if (frames > 1) notes.Add($"first of {frames} frames");
                // Upright by its EXIF orientation, then mirrored and turned as asked (-Flip, -Rotate).
                var orientation = ImageOrientation.Compose(decoded is null ? Orientation(frame.Metadata as BitmapMetadata) : 1, o.Flip, o.Rotate);
                var turned = orientation >= 5;
                int sw = turned ? frame.PixelHeight : frame.PixelWidth, sh = turned ? frame.PixelWidth : frame.PixelHeight;
                var (scaledW, scaledH, w, h) = ImageGeometry.Plan(sw, sh, o.Scale, o.MaxSide, o.Width, o.Height, o.Fit, o.Upscale);
                var srcLength = new FileInfo(src).Length;
                if (planOnly)
                    return new PcImageResult { Status = "WhatIf", Source = src, Path = target, Format = o.Format, SourceWidth = sw, SourceHeight = sh, SourceLength = srcLength, Width = w, Height = h, Engine = ByFfmpeg(o) ? "ffmpeg" : engine, Note = string.Join("; ", notes) };

                BitmapSource bmp = Media.Orient(frame, orientation);
                if (scaledW != sw || scaledH != sh)
                    bmp = new TransformedBitmap(bmp, new ScaleTransform((double)scaledW / sw, (double)scaledH / sh));
                if (bmp.PixelWidth != w || bmp.PixelHeight != h)
                {
                    var x = Math.Max(0, (bmp.PixelWidth - w) / 2);
                    var y = Math.Max(0, (bmp.PixelHeight - h) / 2);
                    bmp = new CroppedBitmap(bmp, new Int32Rect(x, y, Math.Min(w, bmp.PixelWidth - x), Math.Min(h, bmp.PixelHeight - y)));
                }
                token.ThrowIfCancellationRequested();
                if (o.Format is "Jpeg" or "Bmp" or "Heic" && HasAlpha(bmp))
                {
                    bmp = Flatten(bmp, o.Background);
                    notes.Add($"transparency drawn on {o.BackgroundName}");
                }
                if (o.Format is "Jpeg" or "Bmp") bmp = new FormatConvertedBitmap(bmp, PixelFormats.Bgr24, null, 0);

                var dir = System.IO.Path.GetDirectoryName(target)!;
                Directory.CreateDirectory(dir);
                var part = TempName(target, "." + Extension(o.Format));
                temps.Add(part);
                // ffmpeg writes WebP, AVIF and optimised or palette PNG/GIF from a PNG WIC writes first.
                string? png = null;
                BitmapMetadata? meta = null;
                System.Collections.ObjectModel.ReadOnlyCollection<ColorContext>? profiles = null;
                var hasExif = decoded is null && frame.Metadata is BitmapMetadata fm && Exif(fm) is not null;
                if (ByFfmpeg(o))
                {
                    png = TempName(target, ".png");
                    temps.Add(png);
                    Save(new PngBitmapEncoder(), bmp, png, null, null);
                    engine = "ffmpeg";
                    if (!o.Strip && hasExif) notes.Add("metadata not written (ffmpeg)");
                    else if (!o.Strip && decoded is null && frame.ColorContexts is { Count: > 0 }) notes.Add("colour profile not written (ffmpeg)");
                }
                else
                {
                    if (!o.Strip && decoded is null && o.Format is "Jpeg" or "Tiff")
                    {
                        try { meta = CopyMetadata(frame.Metadata as BitmapMetadata, o.Format); }
                        catch (Exception ex) when (MetadataError(ex))
                        {
                            meta = null;
                            notes.Add("metadata not copied");
                        }
                    }
                    else if (!o.Strip && hasExif)
                        notes.Add(o.Format == "Heic" ? "metadata not copied (HEIC)" : $"{o.Format.ToUpperInvariant()} holds no EXIF: metadata left out");
                    profiles = !o.Strip && o.Format is "Jpeg" or "Png" or "Tiff" && frame.ColorContexts is { Count: > 0 } c ? c : null;
                }
                var metaDropped = false;
                void Write(Options oq)
                {
                    if (png is not null)
                    {
                        Ffmpeg(oq.Ffmpeg!, FfmpegEncode(oq, png, part, HasAlpha(bmp)), token);
                        return;
                    }
                    try
                    {
                        try { Save(Encoder(oq), bmp, part, meta, profiles); }
                        catch (Exception) when (meta is not null || profiles is not null)
                        {
                            // An encoder that refuses the copied metadata or profile still writes the pixels.
                            Save(Encoder(oq), bmp, part, null, null);
                            metaDropped = true;
                        }
                    }
                    catch (Exception ex) when (oq.Format == "Heic" && ex is System.Runtime.InteropServices.COMException or NotSupportedException or InvalidOperationException)
                    {
                        throw new NotSupportedException("Windows cannot write HEIC images here (it needs the HEIF Image Extensions and the HEVC Video Extensions from the Microsoft Store): " + ex.Message, ex);
                    }
                }
                if (o.TargetSize > 0)
                {
                    // The highest quality whose file fits, in at most 7 encodes (5…95).
                    int lo = 5, hi = 95, best = -1, written = -1;
                    while (lo <= hi)
                    {
                        var mid = (lo + hi) / 2;
                        Write(o with { Quality = mid });
                        written = mid;
                        token.ThrowIfCancellationRequested();
                        if (new FileInfo(part).Length <= o.TargetSize)
                        {
                            best = mid;
                            lo = mid + 1;
                        }
                        else hi = mid - 1;
                    }
                    if (best < 0)
                    {
                        best = 5;
                        notes.Add($"quality 5, still above {GetPcFolderUsageCommand.FormatBytes(o.TargetSize)}");
                    }
                    else notes.Add($"quality {best} for {GetPcFolderUsageCommand.FormatBytes(o.TargetSize)}");
                    if (written != best) Write(o with { Quality = best });
                }
                else Write(o);
                if (metaDropped) notes.Add("metadata not copied");
                token.ThrowIfCancellationRequested();
                var written2 = new FileInfo(part).Length;
                if (o.SkipLarger && written2 >= srcLength)
                {
                    notes.Add($"not written: {GetPcFolderUsageCommand.FormatBytes(written2)}, not smaller than the original");
                    return new PcImageResult
                    {
                        Status = "Larger", Source = src, Path = target, Format = o.Format,
                        SourceWidth = sw, SourceHeight = sh, SourceLength = srcLength,
                        Width = bmp.PixelWidth, Height = bmp.PixelHeight, Length = written2,
                        Engine = engine, Note = string.Join("; ", notes),
                    };
                }
                if (o.Replace)
                {
                    // Only a result that reads back takes the original's place.
                    if (written2 == 0) throw new IOException($"Nothing was written for {System.IO.Path.GetFileName(src)}: the original is kept.");
                    try { Decode(part); }
                    catch (Exception ex) when (Media.NoCodec(ex) && !string.IsNullOrEmpty(o.Ffmpeg))
                    {
                        Ffmpeg(o.Ffmpeg, ["-i", part, "-frames:v", "1", "-f", "null", "-"], token);
                    }
                    catch (Exception ex) when (ex is not OperationCanceledException)
                    {
                        throw new IOException($"The result for {System.IO.Path.GetFileName(src)} does not read back, so the original is kept: {ex.Message}", ex);
                    }
                    token.ThrowIfCancellationRequested();
                    MediaReplace.Replace(part, src, target, () => temps.Remove(part));
                }
                else
                {
                    var info = new FileInfo(src);
                    File.SetCreationTime(part, info.CreationTime);
                    File.SetLastWriteTime(part, info.LastWriteTime);
                    File.Move(part, target, overwrite: true);
                    temps.Remove(part);
                }
                return new PcImageResult
                {
                    Status = o.Replace ? "Replaced" : "Converted", Source = src, Path = target, Format = o.Format,
                    SourceWidth = sw, SourceHeight = sh, SourceLength = srcLength,
                    Width = bmp.PixelWidth, Height = bmp.PixelHeight, Length = new FileInfo(target).Length,
                    Engine = engine, Note = string.Join("; ", notes),
                };
            }
            finally
            {
                foreach (var t in temps)
                {
                    try { File.Delete(t); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
                }
            }
        }

        private static (BitmapFrame Frame, int Frames) Decode(string file)
        {
            using var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var decoder = BitmapDecoder.Create(s, BitmapCreateOptions.PreservePixelFormat | BitmapCreateOptions.IgnoreColorProfile, BitmapCacheOption.OnLoad);
            if (decoder.Frames.Count == 0) throw new InvalidDataException("No image in " + file);
            return (decoder.Frames[0], decoder.Frames.Count);
        }

        /// <summary>A temporary file next to the target (same volume, so the final move is a rename).</summary>
        private static string TempName(string target, string extension) => MediaTemp.Name(target, extension);

        private static int Orientation(BitmapMetadata? meta)
        {
            if (meta is null) return 1;
            foreach (var q in new[] { "/app1/ifd/{ushort=274}", "/ifd/{ushort=274}" })
            {
                try
                {
                    if (meta.GetQuery(q) is ushort o && o is >= 1 and <= 8) return o;
                }
                catch (Exception ex) when (ex is NotSupportedException or InvalidOperationException or ArgumentException or System.Runtime.InteropServices.COMException) { }
            }
            return 1;
        }

        /// <summary>The source's EXIF block (JPEG: /app1/ifd; TIFF, HEIF: /ifd), or null.</summary>
        private static (BitmapMetadata Block, bool Jpeg)? Exif(BitmapMetadata meta)
        {
            foreach (var (q, jpeg) in new[] { ("/app1/ifd", true), ("/ifd", false) })
            {
                try
                {
                    if (meta.GetQuery(q) is BitmapMetadata block) return (block, jpeg);
                }
                catch (Exception ex) when (ex is NotSupportedException or InvalidOperationException or ArgumentException or System.Runtime.InteropServices.COMException) { }
            }
            return null;
        }

        /// <summary>
        /// New metadata for the target holding the source's EXIF (with its GPS) and XMP, the orientation set to 1
        /// (the pixels are upright now). Null when the source has neither.
        /// </summary>
        private static BitmapMetadata? CopyMetadata(BitmapMetadata? source, string format)
        {
            if (source is null) return null;
            var jpeg = format == "Jpeg";
            var meta = new BitmapMetadata(jpeg ? "jpg" : "tiff");
            var copied = 0;
            if (Exif(source) is { } exif)
            {
                var ifd = jpeg ? "/app1/ifd" : "/ifd";
                copied += CopyTree(exif.Block, meta, ifd);
                if (Has(meta, ifd + "/{ushort=274}")) meta.SetQuery(ifd + "/{ushort=274}", (ushort)1);
            }
            foreach (var q in new[] { "/xmp", "/ifd/xmp" })
            {
                if (Get(source, q) is not BitmapMetadata xmp) continue;
                var root = jpeg ? "/xmp" : "/ifd/xmp";
                copied += CopyTree(xmp, meta, root);
                if (Has(meta, root + "/tiff:Orientation")) meta.SetQuery(root + "/tiff:Orientation", "1");
                break;
            }
            return copied > 0 ? meta : null;
        }

        /// <summary>
        /// Copies a metadata block tag by tag under <paramref name="path"/> (WPF refuses a block taken from another
        /// image), creating sub-blocks (EXIF, GPS, XMP bags) of the same kind first. Tags the target refuses are left
        /// out. Returns how many tags were copied.
        /// </summary>
        private static int CopyTree(BitmapMetadata from, BitmapMetadata to, string path)
        {
            var n = 0;
            foreach (var q in from)
            {
                var value = Get(from, q);
                var target = path + q;
                if (value is BitmapMetadata sub)
                {
                    if (!Has(to, target))
                    {
                        try { to.SetQuery(target, new BitmapMetadata(sub.Format)); }
                        catch (Exception ex) when (MetadataError(ex)) { continue; }
                    }
                    n += CopyTree(sub, to, target);
                }
                else if (value is not null)
                {
                    try
                    {
                        to.SetQuery(target, value);
                        n++;
                    }
                    catch (Exception ex) when (MetadataError(ex)) { }
                }
            }
            return n;
        }

        private static bool MetadataError(Exception ex) =>
            ex is NotSupportedException or InvalidOperationException or ArgumentException or InvalidCastException
                or System.Runtime.InteropServices.COMException or FormatException;

        private static object? Get(BitmapMetadata meta, string query)
        {
            try { return meta.GetQuery(query); }
            catch (Exception ex) when (MetadataError(ex)) { return null; }
        }

        private static bool Has(BitmapMetadata meta, string query)
        {
            try { return meta.ContainsQuery(query); }
            catch (Exception ex) when (MetadataError(ex)) { return false; }
        }

        internal static bool HasAlpha(BitmapSource bmp)
        {
            var f = bmp.Format;
            if (f == PixelFormats.Bgra32 || f == PixelFormats.Pbgra32 || f == PixelFormats.Rgba64 || f == PixelFormats.Prgba64
                || f == PixelFormats.Rgba128Float || f == PixelFormats.Prgba128Float) return true;
            return bmp.Palette is { } p && p.Colors.Any(c => c.A < 255);
        }

        /// <summary>The bitmap drawn on a solid colour (formats without transparency).</summary>
        private static BitmapSource Flatten(BitmapSource bmp, Color background)
        {
            var visual = new DrawingVisual();
            var rect = new Rect(0, 0, bmp.PixelWidth, bmp.PixelHeight);
            using (var dc = visual.RenderOpen())
            {
                dc.DrawRectangle(new SolidColorBrush(background), null, rect);
                dc.DrawImage(bmp, rect);
            }
            var target = new RenderTargetBitmap(bmp.PixelWidth, bmp.PixelHeight, 96, 96, PixelFormats.Pbgra32);
            target.Render(visual);
            return target;
        }

        private static BitmapEncoder Encoder(Options o) => o.Format switch
        {
            "Jpeg" => new JpegBitmapEncoder { QualityLevel = o.Quality > 0 ? o.Quality : 90 },
            "Png" => new PngBitmapEncoder { Interlace = PngInterlaceOption.Off },
            "Tiff" => new TiffBitmapEncoder { Compression = TiffCompressOption.Zip },
            "Bmp" => new BmpBitmapEncoder(),
            "Gif" => new GifBitmapEncoder(),
            "Heic" => HeifEncoder(),
            _ => throw new ArgumentException("No WIC encoder for " + o.Format),
        };

        private static BitmapEncoder HeifEncoder()
        {
            try { return BitmapEncoder.Create(HeifContainer); }
            catch (Exception ex) when (ex is NotSupportedException or ArgumentException or System.Runtime.InteropServices.COMException)
            {
                throw new NotSupportedException("Windows cannot write HEIC images: install the HEIF Image Extensions and the HEVC Video Extensions from the Microsoft Store.", ex);
            }
        }

        private static void Save(BitmapEncoder encoder, BitmapSource bmp, string file, BitmapMetadata? meta, System.Collections.ObjectModel.ReadOnlyCollection<ColorContext>? profiles)
        {
            encoder.Frames.Add(BitmapFrame.Create(bmp, null, meta, profiles));
            using var o = new FileStream(file, FileMode.Create, FileAccess.Write, FileShare.None);
            encoder.Save(o);
        }

        /// <summary>Whether ffmpeg writes the image (from a PNG WIC writes): WebP, AVIF, and optimised or palette PNG/GIF.</summary>
        internal static bool ByFfmpeg(Options o) => o.Format is "Webp" or "Avif" || o.Optimize || o.Palette > 0;

        /// <summary>
        /// ffmpeg's arguments to encode a PNG to WebP or AVIF (transparency kept: AVIF as an alpha plane), to a PNG
        /// with the strongest lossless compression, or to a PNG or GIF of at most -Palette colours.
        /// </summary>
        private static string[] FfmpegEncode(Options o, string png, string output, bool alpha)
        {
            string[] pngOut = ["-c:v", "png", "-compression_level", "9"];
            if (o.Palette > 0)
            {
                var graph = $"[0:v]split[a][b];[a]palettegen=max_colors={o.Palette}:reserve_transparent=1[p];[b][p]paletteuse=dither=sierra2_4a";
                return o.Format == "Png"
                    ? ["-i", png, "-frames:v", "1", "-filter_complex", graph, .. pngOut, output]
                    : ["-i", png, "-frames:v", "1", "-filter_complex", graph, output];
            }
            if (o.Format == "Png") return ["-i", png, "-frames:v", "1", .. pngOut, "-pred", "mixed", output];
            var q = o.Quality > 0 ? o.Quality : o.Format == "Webp" ? 80 : 60;
            if (o.Format == "Webp") return ["-i", png, "-frames:v", "1", "-c:v", "libwebp", "-quality", q.ToString(System.Globalization.CultureInfo.InvariantCulture), output];
            var crf = ((int)Math.Round((100 - q) * 0.63)).ToString(System.Globalization.CultureInfo.InvariantCulture);
            string[] av1 = ["-frames:v", "1", "-c:v", "libaom-av1", "-still-picture", "1", "-crf", crf, "-b:v", "0", "-cpu-used", "6"];
            return alpha
                ? ["-i", png, "-filter_complex", "[0:v]format=yuva444p,split[c][a];[a]alphaextract[al];[c]format=yuv420p[cc]", "-map", "[cc]", "-map", "[al]", .. av1, output]
                : ["-i", png, "-pix_fmt", "yuv420p", .. av1, output];
        }

        /// <summary>Runs ffmpeg (no window, -y, errors only); killed when the command is stopped.</summary>
        private static void Ffmpeg(string exe, string[] args, CancellationToken token)
        {
            var info = new ProcessStartInfo(exe) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true };
            foreach (var a in new[] { "-hide_banner", "-nostdin", "-v", "error", "-y" }) info.ArgumentList.Add(a);
            foreach (var a in args) info.ArgumentList.Add(a);
            using var p = Process.Start(info) ?? throw new InvalidOperationException("ffmpeg did not start: " + exe);
            var err = p.StandardError.ReadToEndAsync(CancellationToken.None);
            _ = p.StandardOutput.ReadToEndAsync(CancellationToken.None);
            while (!p.WaitForExit(100))
            {
                if (!token.IsCancellationRequested) continue;
                try { p.Kill(true); } catch (InvalidOperationException) { }
                token.ThrowIfCancellationRequested();
            }
            if (p.ExitCode != 0)
            {
                var lines = err.GetAwaiter().GetResult().Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                throw new IOException($"ffmpeg failed ({p.ExitCode}): {(lines.Length > 0 ? lines[^1] : "no message")}");
            }
        }
    }
}
