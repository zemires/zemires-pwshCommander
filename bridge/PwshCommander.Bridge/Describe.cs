// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.IO.Compression;
using System.Management.Automation;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

namespace PwshCommander.Bridge;

/// <summary>
/// The explain viewer's facts (#174, docs/design/specs/2026-12-18-explain-viewer-design.md §2–§3): what a file,
/// folder or item is, gathered here in C# so they show at once, and the material a model would get (the head of the
/// text, an archive's tree…). The `describe` op, in the background lane. Shipped describers: generic (always),
/// image, media, archive, executable, folder, item. Files in a zip or a content store are first made local (up to
/// <see cref="LocalLimit"/>), so the same describers apply.
/// </summary>
internal static partial class Describe
{
    /// <summary>The largest excerpt the page may ask for.</summary>
    public const int MaxBytesLimit = 1 << 20;
    /// <summary>Files in a zip or a content store up to this size are extracted / downloaded to be described.</summary>
    private const long LocalLimit = 64L << 20;
    /// <summary>Files up to this size get a SHA-256.</summary>
    private const long HashLimit = 256L << 20;
    /// <summary>Text files up to this size have their lines counted.</summary>
    private const long CountLimit = 16L << 20;
    /// <summary>The version of the shipped describers' facts: part of the explain cache key.</summary>
    public const string Version = "2";

    private static readonly HashSet<string> ImageExt = new(
        ["png", "apng", "jpg", "jpeg", "jfif", "gif", "webp", "avif", "bmp", "ico", "cur", "heic", "heif", "hif", "tif", "tiff", "jxr", "wdp", "dds", "jxl",
         "raf", "dng", "nef", "nrw", "cr2", "cr3", "crw", "arw", "srf", "sr2", "orf", "rw2", "pef", "srw", "3fr", "iiq", "erf", "mos", "mef", "x3f"],
        StringComparer.OrdinalIgnoreCase);
    private static readonly HashSet<string> MediaExt = new(
        ["mp4", "m4v", "mov", "webm", "mkv", "ogv", "avi", "wmv", "mpg", "mpeg", "ts", "m2ts", "3gp",
         "mp3", "wav", "ogg", "oga", "opus", "flac", "m4a", "aac", "weba", "wma", "aiff", "aif"],
        StringComparer.OrdinalIgnoreCase);
    private static readonly HashSet<string> ExecutableExt = new(
        ["exe", "dll", "msi", "sys", "ocx", "cpl", "scr", "efi", "ps1", "psm1", "psd1", "bat", "cmd", "vbs", "js"], StringComparer.OrdinalIgnoreCase);
    private static readonly HashSet<string> RunnableExt = new(
        ["exe", "dll", "msi", "sys", "scr", "com", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "hta", "lnk", "jar", "cpl", "msc"], StringComparer.OrdinalIgnoreCase);

    /// <summary>The reply as it is built; <see cref="ToReply"/> leaves out what was not set.</summary>
    private sealed class Facts(string path)
    {
        public string Path = path;
        public string Kind = "file";
        /// <summary>The target's provider, for matching registered describers (FileSystem, Archive…).</summary>
        public string Provider = "";
        /// <summary>The folder on disk the target is (also through a PSDrive), for describers with Contains.</summary>
        public string? DiskFolder;
        public string Describer = "generic";
        public string Version = Describe.Version;
        public string Instructions = "";
        public string Stamp = "";
        public string Summary = "";
        public readonly List<Dictionary<string, object>> Rows = [];
        public readonly StringBuilder Markdown = new();
        public string? Text;
        public object? Image;
        /// <summary>The image file a vision describer sends (an image target's local copy).</summary>
        public string? ImageFile;
        /// <summary>Further image files a facts script named (Images).</summary>
        public readonly List<string> ImageFiles = [];
        /// <summary>The images for the model (vision): JPEG, base64.</summary>
        public readonly List<string> Images = [];
        public readonly List<string> Notes = [];
        /// <summary>The material in parts, explained one by one, then combined (§4.3).</summary>
        public readonly List<(string Title, string Text)> Parts = [];
        /// <summary>Code: the project folder the read tools are bounded to, and the imports found in it.</summary>
        public string? Project;
        public readonly List<string> Imports = [];
        /// <summary>The describer's tools (read), its per-part and combine instructions.</summary>
        public string[] Tools = [];
        public string PerPart = "";
        public string Combine = "";

        /// <summary>A row; one of the same label already there (a describer refining the generic facts) is replaced.</summary>
        public void Row(string label, string? value)
        {
            if (string.IsNullOrWhiteSpace(value)) return;
            var row = new Dictionary<string, object> { ["label"] = label, ["value"] = OneLine(value) };
            var at = Rows.FindIndex(r => label.Equals(r["label"] as string, StringComparison.Ordinal));
            if (at >= 0) Rows[at] = row;
            else Rows.Add(row);
        }

        public void Bytes(string label, long bytes) => Rows.Add(new() { ["label"] = label, ["value"] = "", ["bytes"] = bytes });

        public void Time(string label, DateTime? utc)
        {
            if (utc is { } t && t.Year > 1601) Rows.Add(new() { ["label"] = label, ["value"] = "", ["time"] = new DateTimeOffset(DateTime.SpecifyKind(t, DateTimeKind.Utc)).ToUnixTimeMilliseconds() });
        }

        public Dictionary<string, object?> ToReply()
        {
            var facts = new Dictionary<string, object?> { ["summary"] = Summary, ["rows"] = Rows };
            if (Notes.Count > 0) Markdown.Append(string.Join("\n", Notes.Select(n => "> " + n))).Append('\n');
            if (Markdown.Length > 0) facts["markdown"] = Markdown.ToString().TrimEnd();
            var r = new Dictionary<string, object?>
            {
                ["path"] = Path,
                ["kind"] = Kind,
                ["describer"] = Describer,
                ["version"] = Version,
                ["provider"] = Provider,
                ["stamp"] = Stamp,
                ["facts"] = facts,
            };
            if (Instructions.Length > 0) r["instructions"] = Instructions;
            if (PerPart.Length > 0) r["perPart"] = PerPart;
            if (Combine.Length > 0) r["combine"] = Combine;
            if (Parts.Count > 0) r["parts"] = Parts.Select(p => new Dictionary<string, string> { ["title"] = p.Title, ["text"] = p.Text }).ToList();
            if (Tools.Length > 0) r["tools"] = Tools;
            if (Project is not null) r["project"] = Project;
            if (Imports.Count > 0) r["imports"] = Imports;
            if (Text is not null) r["text"] = Text;
            if (Image is not null) r["image"] = Image;
            if (Images.Count > 0) r["images"] = Images.Select(d => new Dictionary<string, string> { ["mime"] = "image/jpeg", ["data"] = d }).ToList();
            return r;
        }
    }

    /// <summary>One line of at most 200 characters, as plugin column cells.</summary>
    internal static string OneLine(string s)
    {
        s = string.Join(' ', s.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries).Select(x => x.Trim()));
        return s.Length > 200 ? s[..199] + "…" : s;
    }

    /// <param name="provider">The target's provider as the panel knows it ('' when unknown), for matching describers.</param>
    /// <param name="vision">The page sends images (agent.explainVision, a provider that takes them): a describer that
    /// wants them (the image describer, -Vision) gets its images converted (§7.3).</param>
    public static object Run(Lister lister, Func<Media> media, string path, int maxBytes, string provider = "", bool vision = false)
    {
        maxBytes = Math.Clamp(maxBytes, 0, MaxBytesLimit);
        path = Paths.Plain(path);
        var f = new Facts(path) { Provider = provider };
        if (ArchivePath.TrySplit(path, out var zip, out var inner) && inner.Length > 0)
        {
            f.Provider = "Archive";
            ArchiveEntryFacts(lister, media, f, zip, ArchivePath.Inner(inner), maxBytes);
        }
        else if (Path.IsPathFullyQualified(path) && File.Exists(path))
        {
            f.Provider = "FileSystem";
            DiskFile(lister, media, f, new FileInfo(path), maxBytes, true);
        }
        else if (Path.IsPathFullyQualified(path) && Directory.Exists(path))
        {
            f.Provider = "FileSystem";
            DiskFolder(f, new DirectoryInfo(path), maxBytes);
        }
        else
        {
            var (full, store, storePath) = lister.ResolveTarget(path);
            if (store is not null) StoreItem(lister, media, f, store, storePath!, maxBytes);
            else if (full is not null && File.Exists(full)) DiskFile(lister, media, f, new FileInfo(full), maxBytes, true);
            else if (full is not null && Directory.Exists(full)) DiskFolder(f, new DirectoryInfo(full), maxBytes);
            else Item(lister, f, maxBytes);
        }
        var wantsVision = Registered(lister, f, maxBytes);
        if (vision && wantsVision) VisionImages(media, f);
        return f.ToReply();
    }

    /// <summary>At most this many images per target go to the model, together at most <see cref="VisionBytes"/>.</summary>
    private const int VisionMax = 4;
    private const int VisionBytes = 5 << 20;

    /// <summary>The target's images for the model: its own (an image) and those its facts script named.</summary>
    private static void VisionImages(Func<Media> media, Facts f)
    {
        var files = new List<string>();
        if (f.ImageFile is not null) files.Add(f.ImageFile);
        files.AddRange(f.ImageFiles);
        var total = 0;
        foreach (var file in files.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (f.Images.Count >= VisionMax) { f.Notes.Add($"Only {VisionMax} images go to the model."); break; }
            try
            {
                var (data, bytes) = media().VisionJpeg(file).GetAwaiter().GetResult();
                if (total + bytes > VisionBytes) { f.Notes.Add("Further images left out: 5 MB of images at most."); break; }
                f.Images.Add(data);
                total += bytes;
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                f.Notes.Add($"{Path.GetFileName(file)} could not be prepared for the model: {OneLine(ex.Message)}");
            }
        }
    }

    /// <summary>
    /// The describer the target gets (design §3.3): a registered one that matches, with its facts script (rows after
    /// the built-in ones, the same label replaced) and instructions; else the built-in one of its kind with the
    /// shipped instructions.
    /// </summary>
    /// <returns>Whether the describer wants images (vision).</returns>
    private static bool Registered(Lister lister, Facts f, int maxBytes)
    {
        var d = PcDescribers.Match(f.Path, f.Provider, f.Kind, f.DiskFolder);
        if (d is null)
        {
            if (PcDescribers.Builtin(f.Describer) is not { } b) return false;
            f.Instructions = b.Instructions;
            f.Version = $"{Version}/{b.Version}";
            f.Tools = b.Tools;
            f.PerPart = b.PerPart;
            f.Combine = b.Combine;
            return b.Vision;
        }
        f.Describer = d.Name;
        f.Version = d.Version;
        f.Instructions = d.Instructions;
        f.Tools = d.Tools;
        f.PerPart = d.PerPart;
        f.Combine = d.Combine;
        if (d.MaxBytes > 0 && f.Text is { } t && t.Length > d.MaxBytes) f.Text = t[..d.MaxBytes];
        if (d.Facts is null) return d.Vision;
        try
        {
            var output = lister.Invoke(ps => ps.AddScript(PcDescribers.FactsScript).AddArgument(d.Facts).AddArgument(f.Path),
                PcDescribers.FactsBudget, $"The facts of {d.Name} took over {PcDescribers.FactsBudget.TotalSeconds:0} s.");
            var s = PcDescribers.ReadFacts(output);
            foreach (var (label, value) in s.Rows)
            {
                var i = f.Rows.FindIndex(r => string.Equals(r["label"] as string, label, StringComparison.OrdinalIgnoreCase));
                var row = new Dictionary<string, object> { ["label"] = label, ["value"] = value };
                if (i >= 0) f.Rows[i] = row;
                else f.Rows.Add(row);
            }
            if (!string.IsNullOrWhiteSpace(s.Summary)) f.Summary = s.Summary;
            if (!string.IsNullOrWhiteSpace(s.Markdown)) f.Markdown.Insert(0, s.Markdown.Trim() + "\n\n"); // first: the describer's own is what one looks for
            var max = d.MaxBytes > 0 ? Math.Min(d.MaxBytes, maxBytes) : maxBytes;
            if (s.Text is { Length: > 0 } text) f.Text = text.Length > max ? text[..max] : text;
            if (s.Parts.Count > 0)
            {
                // The script's parts replace the built-in ones: each ≤ max, all ≤ 4 × max (§4.3).
                f.Parts.Clear();
                long used = 0;
                foreach (var (title, ptext) in s.Parts)
                {
                    var cut = ptext.Length > max ? ptext[..max] + "\n… [cut]" : ptext;
                    if (used + cut.Length > 4L * max) { f.Notes.Add($"Only the first {f.Parts.Count} of {s.Parts.Count} parts go to the model."); break; }
                    f.Parts.Add((title, cut));
                    used += cut.Length;
                }
            }
            foreach (var img in s.Images)
            {
                var full = System.IO.Path.IsPathFullyQualified(img) ? img : System.IO.Path.Combine(System.IO.Path.GetDirectoryName(f.Path) ?? "", img);
                if (File.Exists(full)) f.ImageFiles.Add(full);
                else f.Notes.Add($"The image {OneLine(img)} of {d.Name} was not found.");
            }
        }
        catch (Exception ex) when (ex is RuntimeException or TimeoutException or InvalidOperationException)
        {
            f.Notes.Add($"The facts of {d.Name} failed: {OneLine(ex.Message)}");
        }
        return d.Vision;
    }

    // ---------------------------------------------------------------- files

    /// <summary>
    /// A file on disk (or a local copy): with <paramref name="generic"/> its file-system rows, then the head (type,
    /// encoding, lines, hash) and the describer of its kind.
    /// </summary>
    private static void DiskFile(Lister lister, Func<Media> media, Facts f, FileInfo fi, int maxBytes, bool generic)
    {
        var ext = fi.Extension.TrimStart('.');
        if (generic)
        {
            f.Stamp = $"{fi.Length}|{fi.LastWriteTimeUtc.Ticks}";
            f.Bytes("Size", fi.Length);
            f.Time("Created", fi.CreationTimeUtc);
            f.Time("Modified", fi.LastWriteTimeUtc);
            f.Row("Attributes", AttributeText(fi.Attributes, CloudFiles.IsLink(fi)));
            f.Row("Owner", Owner(fi));
            Zone(f, fi.FullName);
        }
        var head = ReadHead(fi.FullName, Math.Max(maxBytes, MagicBytes.HeadLength));
        var magic = MagicBytes.Detect(head);
        var text = TextInfo.Of(head, fi.Length);
        f.Rows.Insert(0, new() { ["label"] = "Type", ["value"] = OneLine(RegisteredType(ext) ?? magic ?? (text is null ? "Binary file" : "Text file")) });
        if (magic is not null && RegisteredType(ext) is not null) f.Row("Content", magic);
        if (text is not null)
        {
            f.Row("Encoding", text.Encoding);
            if (fi.Length <= CountLimit) text.Count(File.ReadAllBytes(fi.FullName));
            f.Row("Line endings", text.LineEndings);
            if (text.Lines >= 0) f.Row("Lines", text.Lines.ToString("N0", System.Globalization.CultureInfo.CurrentCulture));
            f.Text = text.Excerpt(head, maxBytes);
        }
        else f.Text = HexHead(head);
        if (fi.Length <= HashLimit)
        {
            try
            {
                using var s = new FileStream(fi.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16);
                f.Row("SHA-256", Convert.ToHexString(SHA256.HashData(s)));
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        f.Summary = Join(RegisteredType(ext) ?? magic ?? (text is null ? "Binary file" : "Text file"), Size(fi.Length));

        if (ImageExt.Contains(ext)) ImageFacts(media, f, fi.FullName);
        else if (MediaExt.Contains(ext)) MediaFacts(f, fi.FullName);
        else if (OfficeExt.Contains(ext)) OfficeFacts(f, fi.FullName, ext, maxBytes);
        else if (ArchiveFormats.IsArchiveName(fi.Name) || (magic?.StartsWith("ZIP") == true && ext.Length == 0)) ArchiveFacts(f, fi.FullName);
        else if (ExecutableExt.Contains(ext) || magic == "Windows executable (PE)") ExecutableFacts(lister, f, fi.FullName, magic == "Windows executable (PE)");
        else if (DataExt.Contains(ext) && (text is not null || IsSqlite(head))) DataFacts(f, fi, ext, head, maxBytes);
        else if (text is not null && IsLog(fi)) LogFacts(f, fi, maxBytes);
        // Scripts are programs and code: their signature rows stay, the code describer explains them.
        if (CodeExt.Contains(ext) && text is not null)
            CodeFacts(f, fi.FullName, fi.Length <= MaxBytesLimit ? File.ReadAllText(fi.FullName) : f.Text, generic);
    }

    /// <summary>How long the facts wait for an archive that takes long to read.</summary>
    private static readonly TimeSpan ArchiveWait = TimeSpan.FromSeconds(50);

    private static string Label(ArchiveFormat format) => (format.Kind == ArchiveKind.Rar ? "RAR" : format.Name) + " archive";

    /// <summary>An entry of an archive: its own rows, then the describers on an extracted copy when small enough.</summary>
    private static void ArchiveEntryFacts(Lister lister, Func<Media> media, Facts f, string zip, string inner, int maxBytes)
    {
        var index = ArchiveCache.Index(zip, ArchiveWait);
        var where = "in a " + Label(index.Format);
        var entry = index.FindFile(inner);
        if (entry is null)
        {
            // A folder inside the archive (explicit or implied by its entries).
            if (!index.IsFolder(inner)) throw new InvalidOperationException("Not found in the archive: " + f.Path);
            f.Kind = "folder";
            f.Describer = "folder";
            var files = index.Under(inner).Where(e => !e.IsFolder).ToList();
            var size = files.Sum(e => Math.Max(0, e.Size));
            f.Row("Files", files.Count.ToString("N0", System.Globalization.CultureInfo.CurrentCulture));
            f.Bytes("Size", size);
            if (files.Count > 0 && files.All(e => e.Packed >= 0)) f.Bytes("Compressed", files.Sum(e => e.Packed));
            ExtensionTable(f, files.Select(e => (Path.GetExtension(e.Name), Math.Max(0, e.Size))));
            f.Summary = Join("Folder " + where, $"{files.Count:N0} files", Size(size));
            f.Text = Tree(files.Select(e => (e.Name[(inner.Length + 1)..], Math.Max(0, e.Size))));
            return;
        }
        var zi = new FileInfo(zip);
        f.Stamp = $"{zi.Length}|{zi.LastWriteTimeUtc.Ticks}|{entry.Crc ?? (uint)entry.Index:x8}";
        if (entry.Size >= 0) f.Bytes("Size", entry.Size);
        if (entry.Packed >= 0) f.Bytes("Compressed", entry.Packed);
        if (entry.Time is { } time) f.Time("Modified", time.UtcDateTime);
        if (entry.Crc is { } crc) f.Row("CRC-32", crc.ToString("X8"));
        if (entry.Encrypted) f.Row("Encrypted", "yes");
        Zone(f, zip, "Archive's zone");
        var link = entry.Kind == ArchiveItemKind.Skipped;
        // Without a stated size, the archive's own tells: a compressed file that small is worth unpacking.
        if (Math.Max(entry.Size, entry.Size < 0 ? zi.Length : 0) > LocalLimit || entry.Encrypted || link)
        {
            f.Summary = Join(RegisteredType(Path.GetExtension(inner).TrimStart('.')) ?? "File", where, entry.Size >= 0 ? Size(entry.Size) : null);
            f.Notes.Add(link ? "A link or device: it has no content in the archive."
                : entry.Encrypted ? "The entry is encrypted: its content was not read."
                : $"Over {Size(LocalLimit)}: only the archive's facts are shown.");
            return;
        }
        string local;
        try { local = Media.Local(f.Path, limit: LocalLimit); }
        catch (ContentTooLargeException)
        {
            f.Summary = Join(RegisteredType(Path.GetExtension(inner).TrimStart('.')) ?? "File", where);
            f.Notes.Add($"Over {Size(LocalLimit)}: only the archive's facts are shown.");
            return;
        }
        DiskFile(lister, media, f, new FileInfo(local), maxBytes, false);
        f.Summary = Join(f.Summary, where);
    }

    /// <summary>A file or folder of a content store (Az:, S3:, Drop:…).</summary>
    private static void StoreItem(Lister lister, Func<Media> media, Facts f, IPcContentStore store, string storePath, int maxBytes)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(50));
        var stat = store.Stat(storePath, cts.Token) ?? throw new InvalidOperationException("Not found: " + f.Path);
        if (stat.IsFolder)
        {
            f.Kind = "folder";
            f.Describer = "folder";
            var children = store.Children(storePath, cts.Token).Take(10_000).ToList();
            var files = children.Where(c => !c.IsFolder).ToList();
            f.Row("Files", files.Count.ToString("N0", System.Globalization.CultureInfo.CurrentCulture));
            f.Row("Folders", children.Count(c => c.IsFolder).ToString("N0", System.Globalization.CultureInfo.CurrentCulture));
            f.Bytes("Size of its files", files.Sum(c => c.Length));
            f.Time("Newest change", files.Max(c => c.LastWriteUtc));
            ExtensionTable(f, files.Select(c => (Path.GetExtension(c.Name), c.Length)));
            f.Summary = Join("Folder", $"{files.Count:N0} files", Size(files.Sum(c => c.Length)));
            f.Text = string.Join("\n", children.Take(300).Select(c => c.IsFolder ? c.Name + "/" : $"{c.Name} ({Size(c.Length)})"));
            return;
        }
        f.Stamp = $"{stat.Length}|{stat.LastWriteUtc?.Ticks ?? 0}";
        f.Bytes("Size", stat.Length);
        f.Time("Modified", stat.LastWriteUtc);
        if (stat.Length > LocalLimit)
        {
            // Too large to download for this: the head is enough for the type and the text facts.
            var head = lister.Read(f.Path, Math.Max(maxBytes, 4096));
            var text = (head.GetType().GetProperty("text")?.GetValue(head) as string);
            f.Summary = Join(RegisteredType(Path.GetExtension(storePath).TrimStart('.')) ?? (text is null ? "Binary file" : "Text file"), Size(stat.Length));
            if (text is not null) f.Text = text.Length > maxBytes ? text[..maxBytes] : text;
            f.Notes.Add($"Over {Size(LocalLimit)}: not downloaded, only its first bytes were read.");
            return;
        }
        var local = lister.StoreLocal(f.Path) ?? throw new InvalidOperationException("Not a file: " + f.Path);
        DiskFile(lister, media, f, new FileInfo(local), maxBytes, false);
    }

    // ---------------------------------------------------------------- kinds

    private static void ImageFacts(Func<Media> media, Facts f, string file)
    {
        f.Describer = "image";
        f.ImageFile = file;
        try { f.Image = media().Info(file).GetAwaiter().GetResult(); }
        catch (Exception ex) when (ex is not OutOfMemoryException) { f.Notes.Add("The image's details could not be read: " + ex.Message); }
    }

    /// <summary>Video and audio: the Windows property system (the shell's, as Explorer's Details pane).</summary>
    private static void MediaFacts(Facts f, string file)
    {
        f.Describer = "media";
        var p = ShellProperties.Read(file, MediaProps);
        if (p.Count == 0) return;
        if (Num(p, "System.Media.Duration") is { } d && d > 0)
        {
            var t = TimeSpan.FromTicks((long)d);
            f.Row("Duration", t.TotalHours >= 1 ? t.ToString(@"h\:mm\:ss") : t.ToString(@"m\:ss"));
        }
        if (Num(p, "System.Video.FrameWidth") is { } w && Num(p, "System.Video.FrameHeight") is { } h && w > 0)
            f.Row("Frame size", $"{w} × {h}");
        if (Num(p, "System.Video.FrameRate") is { } fr && fr > 0) f.Row("Frame rate", $"{fr / 1000:0.##} fps");
        f.Row("Video codec", FourCc(p.GetValueOrDefault("System.Video.Compression") as string));
        if (Num(p, "System.Video.EncodingBitrate") is { } vb && vb > 0) f.Row("Video bit rate", $"{vb / 1000:N0} kbit/s");
        f.Row("Audio format", AudioFormat(p.GetValueOrDefault("System.Audio.Format") as string));
        if (Num(p, "System.Audio.ChannelCount") is { } ch && ch > 0) f.Row("Channels", ch switch { 1 => "mono", 2 => "stereo", _ => ch.ToString() });
        if (Num(p, "System.Audio.SampleRate") is { } sr && sr > 0) f.Row("Sample rate", $"{sr / 1000:0.###} kHz");
        if (Num(p, "System.Audio.EncodingBitrate") is { } ab && ab > 0) f.Row("Audio bit rate", $"{ab / 1000:N0} kbit/s");
        f.Row("Title", Str(p, "System.Title"));
        f.Row("Artist", Str(p, "System.Music.Artist"));
        f.Row("Album", Str(p, "System.Music.AlbumTitle"));
        f.Row("Genre", Str(p, "System.Music.Genre"));
        if (Num(p, "System.Media.Year") is { } y && y > 0) f.Row("Year", y.ToString());
    }

    private static readonly string[] MediaProps =
    [
        "System.Media.Duration", "System.Video.FrameWidth", "System.Video.FrameHeight", "System.Video.FrameRate",
        "System.Video.Compression", "System.Video.EncodingBitrate", "System.Audio.Format", "System.Audio.ChannelCount",
        "System.Audio.SampleRate", "System.Audio.EncodingBitrate", "System.Title", "System.Music.Artist",
        "System.Music.AlbumTitle", "System.Music.Genre", "System.Media.Year",
    ];

    private static double? Num(Dictionary<string, object?> p, string key) =>
        p.GetValueOrDefault(key) is IConvertible c and not string ? c.ToDouble(System.Globalization.CultureInfo.InvariantCulture) : null;

    private static string? Str(Dictionary<string, object?> p, string key) => p.GetValueOrDefault(key) switch
    {
        string s => s,
        string[] a => string.Join(", ", a),
        object[] a => string.Join(", ", a),
        _ => null,
    };

    /// <summary>A video subtype GUID ({34363248-0000-0010-…}) as its FourCC (H264); other values as they are.</summary>
    private static string? FourCc(string? guid)
    {
        if (guid is null || guid.Length < 9 || !uint.TryParse(guid.TrimStart('{')[..8], System.Globalization.NumberStyles.HexNumber, null, out var v)) return guid;
        var chars = BitConverter.GetBytes(v).Select(b => (char)b).ToArray();
        return chars.All(c => c is >= ' ' and <= '~') ? new string(chars).Trim() : guid;
    }

    /// <summary>An audio subtype GUID by its format tag (WAVE_FORMAT_*).</summary>
    private static string? AudioFormat(string? guid)
    {
        if (guid is null || guid.Length < 9 || !uint.TryParse(guid.TrimStart('{')[..8], System.Globalization.NumberStyles.HexNumber, null, out var tag)) return guid;
        return tag switch
        {
            0x0001 => "PCM",
            0x0003 => "PCM (float)",
            0x0055 => "MP3",
            0x0161 or 0x0162 or 0x0163 => "Windows Media Audio",
            0x1610 or 0x1600 or 0x00FF => "AAC",
            0x2000 => "AC-3",
            0x2001 => "DTS",
            0xF1AC => "FLAC",
            0x704F or 0x6750 => "Opus",
            0x674F or 0x6771 => "Vorbis",
            0x6C61 => "ALAC",
            _ => FourCc(guid),
        };
    }

    /// <summary>An archive: what is in it, the largest entries, executables and encrypted entries.</summary>
    private static void ArchiveFacts(Facts f, string zip)
    {
        f.Describer = "archive";
        try
        {
            var index = ArchiveCache.Index(zip, ArchiveWait);
            var entries = index.Items.Take(200_000).ToList();
            var files = entries.Where(e => !e.IsFolder).ToList();
            var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var e in entries)
            {
                for (var i = e.Name.IndexOf('/'); i > 0; i = e.Name.IndexOf('/', i + 1)) folders.Add(e.Name[..i]);
                if (e.IsFolder) folders.Add(e.Name);
            }
            // Solid archives and single compressed files do not say everything.
            var sized = files.All(e => e.Size >= 0);
            var total = files.Sum(e => Math.Max(0, e.Size));
            var packed = files.All(e => e.Packed >= 0) ? files.Sum(e => e.Packed) : new FileInfo(zip).Length;
            f.Row("Files", files.Count.ToString("N0", System.Globalization.CultureInfo.CurrentCulture));
            f.Row("Folders", folders.Count.ToString("N0", System.Globalization.CultureInfo.CurrentCulture));
            if (sized) f.Bytes("Unpacked size", total);
            if (sized && total > 0) f.Row("Compression", $"{100.0 * packed / total:0}% of the unpacked size");
            var encrypted = files.Count(e => e.Encrypted);
            if (encrypted > 0) f.Row("Encrypted entries", encrypted.ToString("N0", System.Globalization.CultureInfo.CurrentCulture));
            var runnable = files.Where(e => RunnableExt.Contains(Path.GetExtension(e.Name).TrimStart('.'))).ToList();
            if (runnable.Count > 0) f.Row("Executables inside", $"{runnable.Count}: " + string.Join(", ", runnable.Take(5).Select(e => ArchivePath.Leaf(e.Name))) + (runnable.Count > 5 ? ", …" : ""));
            var largest = files.OrderByDescending(e => e.Size).Take(5).ToList();
            if (largest.Count > 1)
            {
                f.Markdown.Append("**Largest entries**\n\n| Entry | Size |\n|---|---:|\n");
                foreach (var e in largest) f.Markdown.Append($"| {Cell(e.Name)} | {Size(e.Size)} |\n");
                f.Markdown.Append('\n');
            }
            f.Summary = Join(index.Format.Kind == ArchiveKind.Zip ? "ZIP archive" : Label(index.Format), $"{files.Count:N0} files", sized ? Size(total) + " unpacked" : null);
            f.Text = Tree(files.Select(e => (e.Name, Math.Max(0, e.Size))));
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { f.Notes.Add("Not a readable archive: " + ex.Message); }
    }

    /// <summary>Programs and scripts: version info, the PE header, the Authenticode signature.</summary>
    private static void ExecutableFacts(Lister lister, Facts f, string file, bool pe)
    {
        f.Describer = "executable";
        if (pe)
        {
            var v = FileVersionInfo.GetVersionInfo(file);
            f.Row("Description", v.FileDescription);
            f.Row("Product", v.ProductName);
            f.Row("Company", v.CompanyName);
            f.Row("File version", v.FileVersion);
            if (v.ProductVersion != v.FileVersion) f.Row("Product version", v.ProductVersion);
            f.Row("Copyright", v.LegalCopyright);
            f.Row("Original name", v.OriginalFilename);
            if (PeHeader.Read(file) is { } h)
            {
                f.Row("Machine", h.Machine);
                f.Row("Kind", Join(h.Dll ? "DLL" : "Program", h.Subsystem, h.DotNet ? ".NET" : "native"));
            }
            if (!string.IsNullOrWhiteSpace(v.FileDescription)) f.Summary = Join(v.FileDescription, f.Summary);
        }
        try
        {
            var r = lister.Invoke(ps => ps.AddScript("""
                param($p)
                $s = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $p -ErrorAction Stop
                [pscustomobject]@{ Status = [string]$s.Status; Signer = $s.SignerCertificate.Subject; Stamped = $null -ne $s.TimeStamperCertificate }
                """).AddArgument(file), TimeSpan.FromSeconds(10), "Checking the signature took over 10 s.");
            if (r.Count > 0)
            {
                var status = r[0].Properties["Status"]?.Value as string;
                var signer = r[0].Properties["Signer"]?.Value as string;
                if (status is not null && status != "NotSupportedFileFormat")
                {
                    f.Row("Signature", status switch
                    {
                        "Valid" => "valid" + (r[0].Properties["Stamped"]?.Value is true ? ", timestamped" : ""),
                        "NotSigned" => "not signed",
                        "HashMismatch" => "INVALID: the file was changed after signing",
                        "NotTrusted" => "not trusted",
                        _ => status,
                    });
                    f.Row("Signer", CommonName(signer));
                }
            }
        }
        catch (Exception ex) when (ex is RuntimeException or TimeoutException or InvalidOperationException) { }
    }

    private static string? CommonName(string? subject)
    {
        if (string.IsNullOrEmpty(subject)) return null;
        var cn = subject.Split(", ").FirstOrDefault(p => p.StartsWith("CN=", StringComparison.Ordinal));
        return cn is null ? subject : cn[3..].Trim('"');
    }

    // ---------------------------------------------------------------- folders and items

    /// <summary>A folder on disk: counts and sizes (bounded walk, no junctions), by extension, newest and oldest change, the tree.</summary>
    private static void DiskFolder(Facts f, DirectoryInfo di, int maxBytes)
    {
        f.Kind = "folder";
        f.Describer = "folder";
        f.DiskFolder = di.FullName;
        f.Time("Created", di.CreationTimeUtc);
        f.Time("Modified", di.LastWriteTimeUtc);
        f.Row("Attributes", AttributeText(di.Attributes, CloudFiles.IsLink(di)));
        f.Row("Owner", Owner(di));
        long files = 0, dirs = 0, size = 0;
        (string Name, DateTime Time)? newest = null, oldest = null;
        var byExt = new List<(string, long)>();
        var clock = Stopwatch.StartNew();
        var cut = false;
        var opts = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = 0 };
        var walk = new System.IO.Enumeration.FileSystemEnumerable<(bool Dir, string Rel, long Len, DateTime Time)>(di.FullName,
            (ref System.IO.Enumeration.FileSystemEntry e) => (e.IsDirectory, Path.Join(e.Directory[di.FullName.TrimEnd('\\').Length..].TrimStart('\\'), e.FileName.ToString()), e.IsDirectory ? 0 : e.Length, e.LastWriteTimeUtc.UtcDateTime), opts)
        {
            ShouldRecursePredicate = CloudFiles.MayEnter,
        };
        var tree = new List<(string, long)>();
        foreach (var e in walk)
        {
            if (files + dirs >= 200_000 || clock.ElapsedMilliseconds > 5000) { cut = true; break; }
            if (e.Dir) { dirs++; if (e.Rel.Count(c => c == '\\') < 2) tree.Add((e.Rel + "\\", -1)); continue; }
            files++;
            size += e.Len;
            byExt.Add((Path.GetExtension(e.Rel), e.Len));
            if (e.Rel.Count(c => c == '\\') < 2) tree.Add((e.Rel, e.Len));
            if (newest is null || e.Time > newest.Value.Time) newest = (e.Rel, e.Time);
            if (oldest is null || e.Time < oldest.Value.Time) oldest = (e.Rel, e.Time);
        }
        var more = cut ? "+" : "";
        f.Row("Files", files.ToString("N0", System.Globalization.CultureInfo.CurrentCulture) + more);
        f.Row("Folders", dirs.ToString("N0", System.Globalization.CultureInfo.CurrentCulture) + more);
        f.Bytes("Size", size);
        if (newest is { } n) { f.Time("Newest change", n.Time); f.Row("Newest file", n.Name); }
        if (oldest is { } o) { f.Time("Oldest change", o.Time); f.Row("Oldest file", o.Name); }
        if (cut) f.Notes.Add("Counted for 5 s or 200 000 entries only: the numbers are a lower bound.");
        ExtensionTable(f, byExt);
        f.Summary = Join("Folder", $"{files:N0}{more} files in {dirs:N0}{more} folders", Size(size) + more);
        var treeText = FolderTree(tree);
        if (treeText.Length > 0)
        {
            var fence = new string('`', Math.Max(3, LongestRun(treeText, '`') + 1));
            f.Markdown.Append($"**Contents**\n\n{fence}tree\n{treeText}\n{fence}\n\n");
        }
        f.Text = treeText + WellKnownFiles(f, di, Math.Max(0, maxBytes - treeText.Length));
    }

    /// <summary>
    /// Relative paths (a folder's ends in `\`) as an indented tree, at most 200 lines: `sub/`, `  a.txt  # 1.2 KB`. The
    /// page shows it as a foldable tree (```tree, lib/tree.ts) and the model reads the same text.
    /// </summary>
    private static string FolderTree(List<(string Rel, long Length)> items)
    {
        const int max = 200;
        // By folder: `\` sorts first, so a folder's items follow it.
        var lines = items.OrderBy(t => t.Rel.Replace('\\', '\u0001'), StringComparer.OrdinalIgnoreCase).Take(max).Select(t =>
        {
            var path = t.Rel.TrimEnd('\\');
            var indent = new string(' ', 2 * path.Count(c => c == '\\'));
            return indent + Path.GetFileName(path) + (t.Length < 0 ? "/" : $"  # {Size(t.Length)}");
        });
        var text = string.Join("\n", lines);
        return items.Count > max ? $"{text}\n# … {items.Count - max:N0} more" : text;
    }

    /// <summary>Files that say what a folder is (design §1), in this order; wildcards match top-level names.</summary>
    private static readonly string[] WellKnown =
        ["README*", "package.json", "*.sln", "*.slnx", "*.csproj", "*.fsproj", "*.vbproj", "Cargo.toml", "pyproject.toml", "go.mod", "pom.xml",
         "build.gradle*", "composer.json", "Gemfile", "*.psd1", "Dockerfile", "docker-compose.y*ml", "Makefile", "LICENSE*", "COPYING*"];

    /// <summary>
    /// The text of the folder's well-known files (README, package.json, project files…), each as a fenced block, at
    /// most <paramref name="budget"/> characters together (each ≤ a third of it or 8 000), as rows "Well-known files".
    /// </summary>
    private static string WellKnownFiles(Facts f, DirectoryInfo di, int budget)
    {
        if (budget < 512) return "";
        var picked = new List<FileInfo>();
        FileInfo[] top;
        // Not the online-only files of a cloud folder: reading one would download it.
        try { top = di.GetFiles().Where(x => !CloudFiles.NeedsDownload((int)x.Attributes)).ToArray(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return ""; }
        foreach (var pattern in WellKnown)
        {
            foreach (var file in top.Where(x => System.IO.Enumeration.FileSystemName.MatchesSimpleExpression(pattern, x.Name)).OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase))
            {
                if (picked.Count < 8 && !picked.Any(p => p.Name.Equals(file.Name, StringComparison.OrdinalIgnoreCase)) && file.Length > 0) picked.Add(file);
            }
        }
        if (picked.Count == 0) return "";
        var sb = new StringBuilder();
        var each = Math.Min(8000, Math.Max(512, budget / 3));
        var shown = new List<string>();
        foreach (var file in picked)
        {
            var left = budget - sb.Length;
            if (left < 256) break;
            var head = ReadHead(file.FullName, Math.Min(each, left));
            if (TextInfo.Of(head, file.Length) is not { } text) continue;
            var body = text.Excerpt(head, Math.Min(each, left - 64));
            var fence = new string('`', Math.Max(3, LongestRun(body, '`') + 1));
            sb.Append($"\n\n## {file.Name}\n\n{fence}\n{body}{(file.Length > body.Length ? "\n…" : "")}\n{fence}");
            shown.Add(file.Name);
        }
        if (shown.Count > 0) f.Row("Well-known files", string.Join(", ", shown));
        return sb.ToString();
    }

    internal static int LongestRun(string s, char c)
    {
        int best = 0, run = 0;
        foreach (var ch in s) { run = ch == c ? run + 1 : 0; if (run > best) best = run; }
        return best;
    }

    /// <summary>An item of another provider (registry key, certificate, process…): its properties, the F3 text.</summary>
    private static void Item(Lister lister, Facts f, int maxBytes)
    {
        f.Kind = "item";
        f.Describer = "item";
        var r = lister.Invoke(ps => ps.AddScript("""
            param($p)
            $i = Microsoft.PowerShell.Management\Get-Item -LiteralPath $p -Force -ErrorAction Stop | Select-Object -First 1
            [pscustomobject]@{ Provider = $i.PSProvider.Name; Type = $i.pstypenames[0]; Container = [bool]$i.PSIsContainer }
            """).AddArgument(f.Path), TimeSpan.FromSeconds(10), "Reading the item took over 10 s.");
        if (r.Count == 0) throw new InvalidOperationException("Not found: " + f.Path);
        var provider = r[0].Properties["Provider"]?.Value as string ?? "";
        f.Provider = provider;
        var type = r[0].Properties["Type"]?.Value as string ?? "";
        var container = r[0].Properties["Container"]?.Value is true;
        f.Row("Provider", provider);
        f.Row("Type", type);
        f.Row("Container", container ? "yes" : "no");
        f.Summary = Join(provider + " item", type.Split('.').LastOrDefault());
        try
        {
            var head = lister.Read(f.Path, Math.Max(maxBytes, 4096));
            if (head.GetType().GetProperty("text")?.GetValue(head) is string text && text.Length > 0)
            {
                f.Text = text.Length > maxBytes ? text[..maxBytes] : text;
                var shown = text.Length > 4000 ? text[..4000] + "\n…" : text;
                f.Markdown.Append("```text\n").Append(shown.Replace("```", "``\u200b`")).Append("\n```\n");
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException or RuntimeException or TimeoutException) { }
    }

    // ---------------------------------------------------------------- helpers

    private static byte[] ReadHead(string file, int length)
    {
        using var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var buf = new byte[(int)Math.Min(fs.Length, length)];
        var n = fs.ReadAtLeast(buf, buf.Length, throwOnEndOfStream: false);
        return n == buf.Length ? buf : buf[..n];
    }

    /// <summary>The name Windows gives the extension's type ("Microsoft Word Document"), or null.</summary>
    internal static string? RegisteredType(string ext)
    {
        if (ext.Length == 0) return null;
        try
        {
            using var k = Registry.ClassesRoot.OpenSubKey("." + ext);
            if (k?.GetValue("") is not string progId || progId.Length == 0) return null;
            using var p = Registry.ClassesRoot.OpenSubKey(progId);
            return p?.GetValue("") is string name && name.Trim().Length > 0 ? name.Trim() : null;
        }
        catch (Exception ex) when (ex is System.Security.SecurityException or IOException or UnauthorizedAccessException) { return null; }
    }

    private static string? AttributeText(FileAttributes a, bool link)
    {
        var names = new List<string>();
        if ((a & FileAttributes.ReadOnly) != 0) names.Add("read-only");
        if ((a & FileAttributes.Hidden) != 0) names.Add("hidden");
        if ((a & FileAttributes.System) != 0) names.Add("system");
        if ((a & FileAttributes.Compressed) != 0) names.Add("compressed");
        if ((a & FileAttributes.Encrypted) != 0) names.Add("encrypted (EFS)");
        if (link) names.Add("link");
        if ((a & FileAttributes.Offline) != 0) names.Add("offline");
        if ((a & FileAttributes.SparseFile) != 0) names.Add("sparse");
        if (((int)a & 0x400000) != 0) names.Add("online only (cloud)"); // FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
        return names.Count == 0 ? null : string.Join(", ", names);
    }

    private static string? Owner(FileSystemInfo fi)
    {
        try
        {
            var sec = fi is FileInfo file ? (System.Security.AccessControl.FileSystemSecurity)file.GetAccessControl(System.Security.AccessControl.AccessControlSections.Owner)
                : ((DirectoryInfo)fi).GetAccessControl(System.Security.AccessControl.AccessControlSections.Owner);
            return sec.GetOwner(typeof(NTAccount))?.Value;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or IdentityNotMappedException or SystemException) { return null; }
    }

    /// <summary>The Mark of the Web: zone and where it came from.</summary>
    private static void Zone(Facts f, string file, string label = "Zone")
    {
        var motw = ArchivePath.ReadMotw(file);
        if (motw is null) return;
        string? Value(string key) => motw.Split('\n').Select(l => l.Trim()).FirstOrDefault(l => l.StartsWith(key + "=", StringComparison.OrdinalIgnoreCase))?[(key.Length + 1)..];
        var zone = Value("ZoneId") switch
        {
            "0" => "this computer",
            "1" => "local intranet",
            "2" => "trusted sites",
            "3" => "internet (downloaded)",
            "4" => "restricted sites",
            { } z => "zone " + z,
            null => null,
        };
        f.Row(label, zone);
        f.Row("Downloaded from", Value("HostUrl"));
        f.Row("Referrer", Value("ReferrerUrl"));
    }

    /// <summary>The extensions with the most bytes, as a Markdown table under the facts.</summary>
    private static void ExtensionTable(Facts f, IEnumerable<(string Ext, long Length)> items)
    {
        var groups = items.GroupBy(i => i.Ext.Length == 0 ? "(none)" : i.Ext.ToLowerInvariant())
            .Select(g => (Ext: g.Key, Files: g.Count(), Size: g.Sum(i => i.Length)))
            .OrderByDescending(g => g.Size).ThenByDescending(g => g.Files).ToList();
        if (groups.Count < 2) return;
        f.Markdown.Append("**By extension**\n\n| Extension | Files | Size |\n|---|---:|---:|\n");
        foreach (var g in groups.Take(8)) f.Markdown.Append($"| {Cell(g.Ext)} | {g.Files:N0} | {Size(g.Size)} |\n");
        if (groups.Count > 8)
        {
            var rest = groups.Skip(8).ToList();
            f.Markdown.Append($"| {rest.Count} others | {rest.Sum(g => g.Files):N0} | {Size(rest.Sum(g => g.Size))} |\n");
        }
        f.Markdown.Append('\n');
    }

    /// <summary>Paths and sizes as an indented list, at most 300 lines.</summary>
    private static string Tree(IEnumerable<(string Name, long Length)> items) =>
        string.Join("\n", items.OrderBy(i => i.Name, StringComparer.OrdinalIgnoreCase).Take(300).Select(i => $"{i.Name.Replace('\\', '/')} ({Size(i.Length)})"));

    private static string HexHead(byte[] head)
    {
        var n = Math.Min(head.Length, 256);
        var sb = new StringBuilder();
        for (var i = 0; i < n; i += 16)
        {
            sb.Append(i.ToString("X4")).Append("  ");
            sb.AppendJoin(' ', head.Skip(i).Take(Math.Min(16, n - i)).Select(b => b.ToString("X2")));
            sb.Append('\n');
        }
        return sb.ToString().TrimEnd();
    }

    private static string Cell(string s) => s.Replace("|", "\\|").Replace("\r", " ").Replace("\n", " ");

    private static string Join(params string?[] parts) => string.Join(" · ", parts.Where(p => !string.IsNullOrWhiteSpace(p)));

    /// <summary>Bytes as the panels show them (KB, MB, GB with one decimal).</summary>
    internal static string Size(long bytes)
    {
        string[] units = ["bytes", "KB", "MB", "GB", "TB"];
        if (bytes < 1024) return $"{bytes:N0} bytes";
        double v = bytes;
        var u = 0;
        while (v >= 1024 && u < units.Length - 1) { v /= 1024; u++; }
        return $"{v:0.#} {units[u]}";
    }

    /// <summary>A text file's encoding, line endings and lines (from its head, or all of it when small).</summary>
    private sealed class TextInfo
    {
        public string Encoding = "";
        public string? LineEndings;
        public long Lines = -1;
        private System.Text.Encoding _decoder = new UTF8Encoding(false);
        private int _bom;

        /// <summary>Null for binary content (a NUL in the first 8000 bytes without a UTF-16 BOM).</summary>
        public static TextInfo? Of(byte[] head, long length)
        {
            var t = new TextInfo();
            if (head.Length >= 3 && head[0] == 0xEF && head[1] == 0xBB && head[2] == 0xBF) { t.Encoding = "UTF-8 with BOM"; t._bom = 3; return t; }
            if (head.Length >= 2 && head[0] == 0xFF && head[1] == 0xFE) { t.Encoding = "UTF-16 LE with BOM"; t._decoder = System.Text.Encoding.Unicode; t._bom = 2; return t; }
            if (head.Length >= 2 && head[0] == 0xFE && head[1] == 0xFF) { t.Encoding = "UTF-16 BE with BOM"; t._decoder = System.Text.Encoding.BigEndianUnicode; t._bom = 2; return t; }
            if (head.AsSpan(0, Math.Min(head.Length, 8000)).Contains((byte)0)) return null;
            if (head.All(b => b < 0x80)) { t.Encoding = "ASCII"; return t; }
            // A head cut inside a UTF-8 sequence is still UTF-8: drop up to three bytes at its end before checking.
            var strict = new UTF8Encoding(false, true);
            for (var cut = 0; cut <= (head.LongLength < length ? 3 : 0) && cut < head.Length; cut++)
            {
                try { strict.GetCharCount(head, 0, head.Length - cut); t.Encoding = "UTF-8"; return t; }
                catch (DecoderFallbackException) { }
            }
            var cp = System.Globalization.CultureInfo.CurrentCulture.TextInfo.ANSICodePage;
            t.Encoding = $"ANSI (code page {cp})";
            try { t._decoder = CodePagesEncodingProvider.Instance.GetEncoding(cp) ?? System.Text.Encoding.Latin1; }
            catch (ArgumentException) { t._decoder = System.Text.Encoding.Latin1; }
            return t;
        }

        public void Count(byte[] all)
        {
            var s = _decoder.GetString(all, _bom, all.Length - _bom);
            long crlf = 0, lf = 0, cr = 0;
            for (var i = 0; i < s.Length; i++)
            {
                if (s[i] == '\r') { if (i + 1 < s.Length && s[i + 1] == '\n') { crlf++; i++; } else cr++; }
                else if (s[i] == '\n') lf++;
            }
            var breaks = crlf + lf + cr;
            Lines = s.Length == 0 ? 0 : breaks + (s.EndsWith('\n') || s.EndsWith('\r') ? 0 : 1);
            var kinds = new List<string>();
            if (crlf > 0) kinds.Add("CRLF");
            if (lf > 0) kinds.Add("LF");
            if (cr > 0) kinds.Add("CR");
            LineEndings = kinds.Count switch { 0 => "none (one line)", 1 => kinds[0], _ => "mixed: " + string.Join(", ", kinds) };
        }

        /// <summary>The head as text for the model, at most maxBytes of it.</summary>
        public string Excerpt(byte[] head, int maxBytes)
        {
            var n = Math.Min(head.Length, maxBytes + _bom);
            if (n <= _bom) return "";
            var s = _decoder.GetString(head, _bom, n - _bom);
            return s.TrimEnd('\uFFFD');
        }
    }
}

/// <summary>A PE file's header: machine, DLL or program, subsystem, .NET (a CLR header).</summary>
internal sealed record PeHeader(string Machine, bool Dll, string? Subsystem, bool DotNet)
{
    public static PeHeader? Read(string file)
    {
        try
        {
            using var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var br = new BinaryReader(fs);
            if (fs.Length < 0x40 || br.ReadUInt16() != 0x5A4D) return null;
            fs.Position = 0x3C;
            var pe = br.ReadInt32();
            if (pe <= 0 || pe > fs.Length - 24) return null;
            fs.Position = pe;
            if (br.ReadUInt32() != 0x00004550) return null;
            var machine = br.ReadUInt16();
            fs.Position = pe + 4 + 16;
            var optSize = br.ReadUInt16();
            var characteristics = br.ReadUInt16();
            var opt = pe + 24;
            if (optSize < 0x60 || opt + optSize > fs.Length) return new PeHeader(MachineName(machine), (characteristics & 0x2000) != 0, null, false);
            fs.Position = opt;
            var magic = br.ReadUInt16();
            fs.Position = opt + 68;
            var subsystem = br.ReadUInt16();
            // The data directories start at 96 (PE32) or 112 (PE32+); the CLR header is the 15th.
            var dirs = opt + (magic == 0x20B ? 112 : 96);
            var clr = false;
            if (dirs + 15 * 8 <= opt + optSize)
            {
                fs.Position = dirs + 14 * 8;
                clr = br.ReadUInt32() != 0 && br.ReadUInt32() != 0;
            }
            return new PeHeader(MachineName(machine), (characteristics & 0x2000) != 0, subsystem switch
            {
                1 => "driver or native",
                2 => "Windows GUI",
                3 => "console",
                9 => "Windows CE",
                10 or 11 or 12 or 13 => "EFI",
                _ => null,
            }, clr);
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }

    private static string MachineName(ushort m) => m switch
    {
        0x014C => "x86",
        0x8664 => "x64",
        0xAA64 => "ARM64",
        0x01C4 => "ARM",
        0xA641 => "ARM64EC",
        0x0200 => "Itanium",
        _ => $"0x{m:X4}",
    };
}

/// <summary>
/// Windows property system values (System.Media.Duration…) through Shell.Application's ExtendedProperty, on an STA
/// thread with a timeout: a media file's properties come from the shell's property handlers. One read at a time: the
/// shell hands out shared objects, and describes run in parallel. COM objects are left to the GC (releasing them by
/// force broke a parallel read's RCW), and every exception stays on the thread, whose failure would end pwsh.
/// </summary>
internal static class ShellProperties
{
    private static readonly object Gate = new();

    public static Dictionary<string, object?> Read(string file, IReadOnlyList<string> names)
    {
        Dictionary<string, object?>? done = null;
        var t = new Thread(() =>
        {
            try
            {
                lock (Gate)
                {
                    var result = new Dictionary<string, object?>();
                    var type = Type.GetTypeFromProgID("Shell.Application");
                    if (type is null) return;
                    dynamic shell = Activator.CreateInstance(type)!;
                    dynamic? folder = shell.NameSpace(Path.GetDirectoryName(file));
                    dynamic? item = folder?.ParseName(Path.GetFileName(file));
                    if (item is null) return;
                    foreach (var n in names)
                    {
                        try { result[n] = (object?)item.ExtendedProperty(n); }
                        catch (Exception ex) when (ex is System.Runtime.InteropServices.COMException or ArgumentException) { }
                    }
                    Volatile.Write(ref done, result);
                }
            }
            catch (Exception)
            {
                // Any failure (a COM error, a binder error, a released object) means no properties.
            }
        }) { IsBackground = true, Name = "pwshCommander shell properties" };
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        if (!t.Join(TimeSpan.FromSeconds(10))) return [];
        return Volatile.Read(ref done) ?? [];
    }
}

