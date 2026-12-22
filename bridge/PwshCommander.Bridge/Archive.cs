// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.IO.Compression;

namespace PwshCommander.Bridge;

/// <summary>
/// Archives browsed like folders. A path into an archive continues after the archive's file name,
/// as in Total Commander: <c>C:\dir\backup.zip\sub\file.txt</c>. Inside, entry names use '/'.
/// </summary>
internal static class ArchivePath
{
    /// <summary>
    /// Splits a path at the archive it passes through: the first existing file with an archive's extension, else (an
    /// archive opened under another name, such as app.jar) an existing file that the path continues past. inner is the
    /// part after it ("" = the archive's root; for the archive file itself the caller decides what it means).
    /// </summary>
    public static bool TrySplit(string path, out string zip, out string inner)
    {
        zip = inner = "";
        if (string.IsNullOrEmpty(path)) return false;
        var p = Paths.Plain(path).Replace('/', '\\');
        if (!(p.Length >= 2 && p[1] == ':') && !p.StartsWith(@"\\", StringComparison.Ordinal)) return false;
        for (var from = 0; from < p.Length;)
        {
            var end = p.IndexOf('\\', from);
            if (end < 0) end = p.Length;
            if (ArchiveFormats.IsArchiveName(p[from..end]) && File.Exists(p[..end])) return Split(p, end, out zip, out inner);
            from = end + 1;
        }
        // Below a file that is no archive by its name. A "." or ".." after it is part of the path into the archive (a
        // hostile entry), not a step in the file system: only what comes before it is looked up.
        p = p.TrimEnd('\\');
        var last = DotSegment(p);
        if (last < 0)
        {
            last = p.LastIndexOf('\\');
            if (last <= 0 || Directory.Exists(p[..last])) return false;
        }
        for (var end = last; end > 2; end = p.LastIndexOf('\\', end - 1))
        {
            if (File.Exists(p[..end])) return Split(p, end, out zip, out inner);
            if (Directory.Exists(p[..end])) return false;
        }
        return false;
    }

    private static bool Split(string p, int end, out string zip, out string inner)
    {
        zip = p[..end];
        inner = end >= p.Length ? "" : Inner(p[(end + 1)..]);
        return true;
    }

    /// <summary>Where the first "." or ".." segment starts (its backslash), or -1.</summary>
    private static int DotSegment(string p)
    {
        for (var i = p.IndexOf("\\.", StringComparison.Ordinal); i >= 0; i = p.IndexOf("\\.", i + 1, StringComparison.Ordinal))
        {
            var end = p.IndexOf('\\', i + 1);
            if (p[(i + 1)..(end < 0 ? p.Length : end)] is "." or "..") return i;
        }
        return -1;
    }

    /// <summary>Opens a file for reading without keeping others from changing, renaming or deleting it.</summary>
    public static FileStream OpenFile(string file) =>
        new(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16);

    /// <summary>A path inside an archive (not the archive file itself).</summary>
    public static bool IsInside(string path) => TrySplit(path, out _, out var inner) && inner.Length > 0;

    public static string Inner(string s) => s.Replace('\\', '/').Trim('/');

    public static string Virtual(string zip, string inner) =>
        inner.Length == 0 ? zip : zip + "\\" + inner.Replace('/', '\\');

    public static string Leaf(string inner)
    {
        var i = inner.LastIndexOf('/');
        return i < 0 ? inner : inner[(i + 1)..];
    }

    public static string ParentOf(string inner)
    {
        var i = inner.LastIndexOf('/');
        return i < 0 ? "" : inner[..i];
    }

    /// <summary>
    /// root + a relative path taken from an archive entry name, refusing names that would land outside root
    /// ("Zip Slip": "..", rooted or drive-qualified names, alternate data streams).
    /// </summary>
    public static string SafeJoin(string root, string rel)
    {
        var full = System.IO.Path.GetFullPath(root);
        var baseDir = full.EndsWith('\\') ? full : full + "\\";
        var r = rel.Replace('/', '\\');
        if (r.Length == 0 || System.IO.Path.IsPathRooted(r) || r.Contains(':'))
            throw new IOException("Unsafe path in archive: " + rel);
        var target = System.IO.Path.GetFullPath(System.IO.Path.Combine(baseDir, r));
        if (!target.StartsWith(baseDir, StringComparison.OrdinalIgnoreCase))
            throw new IOException("Unsafe path in archive: " + rel);
        return target;
    }

    /// <summary>The archive's Mark of the Web (its Zone.Identifier stream), or null if it has none.</summary>
    public static string? ReadMotw(string zip)
    {
        try
        {
            var ads = zip + ":Zone.Identifier";
            return File.Exists(ads) ? File.ReadAllText(ads) : null;
        }
        catch { return null; }
    }

    /// <summary>Gives a file extracted from a downloaded archive the archive's Mark of the Web, as Explorer does.</summary>
    public static void WriteMotw(string file, string? motw)
    {
        if (motw is null) return;
        try { File.WriteAllText(file + ":Zone.Identifier", motw); }
        catch { /* a file system without alternate data streams (FAT, some shares) */ }
    }
}

internal static class Archive
{
    public const string Provider = "Archive";

    public static ZipArchive OpenRead(string zip) =>
        new(ArchivePath.OpenFile(zip), ZipArchiveMode.Read);

    /// <summary>How long a listing waits for an archive that takes long to read (the app gives up after 120 s).</summary>
    private static readonly TimeSpan ListWait = TimeSpan.FromSeconds(110);
    /// <summary>... and the head of a file (60 s).</summary>
    private static readonly TimeSpan ReadWait = TimeSpan.FromSeconds(50);

    /// <summary>The most that is decoded to a copy only to show the head of a file.</summary>
    public const long KeepLimit = 64L << 20;

    private static long Ms(DateTimeOffset? t) => t?.ToUnixTimeMilliseconds() ?? 0;

    /// <summary>The listing of a folder inside an archive, shaped like Lister.List's.</summary>
    public static object List(string zip, string inner)
    {
        var index = ArchiveCache.Index(zip, ListWait);
        var prefix = inner.Length == 0 ? "" : inner + "/";
        var dirs = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        var files = new Dictionary<string, Entry>(StringComparer.OrdinalIgnoreCase);
        if (!index.IsFolder(inner)) throw new InvalidOperationException("Not found in the archive: " + ArchivePath.Virtual(zip, inner));
        foreach (var e in index.Items)
        {
            if (!e.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
            var rel = e.Name[prefix.Length..];
            var slash = rel.IndexOf('/');
            if (slash == 0 || rel.Length == 0) continue;
            // A sub folder: explicit, or implied by an entry below it.
            if (slash > 0) dirs.TryAdd(rel[..slash], 0);
            else if (e.IsFolder) dirs[rel] = Math.Max(dirs.GetValueOrDefault(rel), Ms(e.Time));
            else files[rel] = new Entry(rel, false, e.Size, Ms(e.Time), "");
        }

        var items = new List<Entry>(dirs.Count + files.Count);
        foreach (var (d, t) in dirs) items.Add(new Entry(d, true, -1, t, ""));
        foreach (var f in files.Values) if (!dirs.ContainsKey(f.n)) items.Add(f);
        return new
        {
            path = ArchivePath.Virtual(zip, inner),
            provider = Provider,
            parent = inner.Length == 0 ? Path.GetDirectoryName(zip) : ArchivePath.Virtual(zip, ArchivePath.ParentOf(inner)),
            errors = 0,
            items,
            archive = zip,
            archiveFormat = index.Format.Name,
            archiveOps = new { write = index.CanChange },
            // The drive the archive is on.
            space = DiskSpace.Of(Path.GetDirectoryName(zip)),
        };
    }

    /// <summary>The file inner names in an archive; an error when there is none, or it cannot be read.</summary>
    public static ArchiveItem FileIn(ArchiveIndex index, string inner)
    {
        var item = index.FindFile(ArchivePath.Inner(inner)) ?? throw new InvalidOperationException("Not a file: " + ArchivePath.Virtual(index.File, inner));
        ArchiveReaders.CheckReadable(item);
        return item;
    }

    /// <summary>Head of a file inside an archive (F3), shaped like Lister.Read's.</summary>
    public static object Read(string zip, string inner, int maxBytes)
    {
        var index = ArchiveCache.Index(zip, ReadWait);
        var item = FileIn(index, inner);
        // Entries that open directly are read only as far as needed; the others are decoded once and kept, unless large.
        FileStream? copy = null;
        if (index.Sequential && item.Size <= KeepLimit)
        {
            try { copy = ArchiveCache.Content(index, item, ReadWait, KeepLimit); }
            catch (ContentTooLargeException) { /* a compressed file does not say its size */ }
        }
        using var reader = copy is null ? index.OpenReader() : null;
        using var s = copy ?? reader!.Open(item.Target ?? item);
        // -1: unknown, more than the head.
        var size = copy?.Length ?? item.Size;
        if (size < 0)
        {
            var start = new byte[maxBytes];
            var got = s.ReadAtLeast(start, start.Length, throwOnEndOfStream: false);
            return Lister.Head(ArchivePath.Virtual(zip, inner), -1, start, got);
        }
        var buf = new byte[(int)Math.Min(size, maxBytes)];
        var read = s.ReadAtLeast(buf, buf.Length, throwOnEndOfStream: false);
        return Lister.Head(ArchivePath.Virtual(zip, inner), size, buf, read);
    }

    public static object DirSize(string zip, string inner)
    {
        long size = 0, files = 0;
        var dirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var e in ArchiveCache.Index(zip).Under(inner))
        {
            if (e.Name.Length == inner.Length) continue;
            var rel = e.Name[(inner.Length + 1)..];
            var last = rel.LastIndexOf('/');
            if (last > 0) dirs.Add(rel[..last]);
            if (e.IsFolder) dirs.Add(rel);
            else
            {
                files++;
                size += Math.Max(0, e.Size);
            }
        }
        return new { size, files, dirs = (long)dirs.Count };
    }
}

/// <summary>
/// Copy, move, delete, rename and folders across the file system and archives, used by the
/// *-PcArchiveItem cmdlets. Reports per item through the callbacks; one failing item does not stop the rest.
/// Changes to archives other than zip are written by <see cref="Complete"/> (or at the end of a transfer into one).
/// </summary>
internal sealed class ArchiveOps : IDisposable
{
    private readonly Dictionary<string, IArchiveHandle> _handles = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, (ArchiveIndex Index, IArchiveReader Reader)> _sources = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _write = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<Stream> _copies = new();
    public Action<string, int, int>? Progress; // current item, done, total
    public Func<bool> Stopping = () => false;
    public Action<string>? Warn;
    /// <summary>Existing files and entries at the destination: asked about, unless -Force (see Overwrite).</summary>
    public OverwritePolicy Overwrites = new();

    /// <summary>A file or folder to transfer, with its path relative to the destination folder.</summary>
    // Files of an archive carry the archive's Mark of the Web (Motw) and their entry. Link: a junction or folder link
    // on disk, or a link or device in an archive; not followed and not written.
    private sealed record Item(string Rel, bool IsDir, DateTimeOffset Time, Func<Stream>? Open, string? FsPath, string? Motw = null, long? Size = null, bool Link = false, ArchiveItem? Entry = null);

    /// <summary>What one source brings. Archive: the archive its files are read from in archive order (Sequential; also a plain tar, which is searched from its start for each file).</summary>
    private sealed class Plan(string source, List<Item> items, string? archive)
    {
        public string Source { get; } = source;
        public List<Item> Items { get; } = items;
        public string? Archive { get; } = archive;
        public List<Item> Written { get; } = new();
        public bool Skipped;
        public bool Failed;
        public bool Done;
    }

    private static string Full(string path) => System.IO.Path.GetFullPath(path);

    // ------------------------------------------------------------------ archives

    /// <summary>
    /// Declares an archive that will be written, before any is opened (one handle per file). Refuses one that cannot
    /// be changed, or a new one of a format that cannot be created.
    /// </summary>
    public void WillWrite(string zip, string? hint = null)
    {
        zip = Full(zip);
        if (!_write.Add(zip)) return;
        try { CheckWritable(zip, hint); }
        catch
        {
            _write.Remove(zip);
            throw;
        }
    }

    private static void CheckWritable(string zip, string? hint)
    {
        var name = System.IO.Path.GetFileName(zip);
        if (new FileInfo(zip) is { Exists: true, Length: > 0 })
        {
            if (!ArchiveReaders.CanChange(zip, ArchiveReaders.FormatOf(zip)))
                throw new NotSupportedException($"{name} is read-only: only .zip and .tar archives (also .gz, .bz2 and .zst ones) can be changed{hint}");
        }
        else if (ArchiveFormats.ByName(name) is { CanCreate: false } f)
            throw new NotSupportedException($"{f.Extensions[0]} archives cannot be created: use {Creatable}");
    }

    private static string Creatable => string.Join(", ", ArchiveFormats.All.Where(f => f.CanCreate).Select(f => f.Extensions[0]));

    private IArchiveHandle Handle(string zip)
    {
        zip = Full(zip);
        if (!_handles.TryGetValue(zip, out var h)) _handles[zip] = h = OpenHandle(zip);
        return h;
    }

    private static IArchiveHandle OpenHandle(string zip)
    {
        var format = new FileInfo(zip) is { Exists: true, Length: > 0 } ? ArchiveReaders.FormatOf(zip) : ArchiveFormats.ByName(zip);
        // A name without a known extension becomes a zip.
        return format is null or { Kind: ArchiveKind.Zip } ? new ZipHandle(zip) : new StagedHandle(zip, format);
    }

    /// <summary>An archive that is only read, or one whose changes are staged: as it is on disk.</summary>
    private (ArchiveIndex Index, IArchiveReader Reader) Source(string zip)
    {
        zip = Full(zip);
        if (!_sources.TryGetValue(zip, out var s))
        {
            var index = ArchiveCache.Index(zip);
            _sources[zip] = s = (index, index.OpenReader());
        }
        return s;
    }

    private bool ReadsHandle(string zip) => _write.Contains(Full(zip)) && !Handle(zip).Staged;

    // ------------------------------------------------------------------ sources

    private Plan Collect(string source, string? skip)
    {
        var items = new List<Item>();
        if (ArchivePath.TrySplit(source, out var zip, out var inner) && inner.Length > 0)
        {
            // A zip that this operation also writes is read through its handle.
            var h = ReadsHandle(zip) ? (ZipHandle)Handle(zip) : null;
            var index = h is null ? Source(zip).Index : null;
            var view = h ?? (IArchiveView)index!;
            var leaf = ArchivePath.Leaf(inner);
            var motw = ArchivePath.ReadMotw(zip);
            Item Entry(string rel, ArchiveItem e)
            {
                var time = e.Time ?? DateTimeOffset.Now;
                if (e.IsFolder) return new Item(rel, true, time, null, null, Entry: e);
                if (e.Encrypted) throw new NotSupportedException(ArchiveReaders.PasswordMessage);
                if (e.Kind == ArchiveItemKind.Skipped) return new Item(rel, false, time, null, null, Link: true, Entry: e);
                Func<Stream> open = h is not null ? () => h.Open(e) : () => Source(zip).Reader.Open(e.Target ?? e);
                return new Item(rel, false, time, open, null, motw, e.Size < 0 ? null : e.Size, Entry: e);
            }
            var plan = new Plan(source, items, index is not null && (index.Sequential || index.Format.Kind == ArchiveKind.Tar) ? Full(zip) : null);
            if (view.Find(inner) is { IsFolder: false } file)
            {
                items.Add(Entry(leaf, file));
                return plan;
            }
            if (!view.IsFolder(inner)) throw new FileNotFoundException("Not found: " + source);
            items.Add(new Item(leaf, true, DateTimeOffset.Now, null, null));
            foreach (var e in view.Under(inner))
                if (e.Name.Length > inner.Length) items.Add(Entry(leaf + e.Name[inner.Length..], e));
            return plan;
        }

        var full = Full(source);
        if (File.Exists(full))
        {
            if (skip is not null && string.Equals(full, skip, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Cannot pack an archive into itself: " + source);
            items.Add(FileItem(System.IO.Path.GetFileName(full), new FileInfo(full)));
            return new Plan(source, items, null);
        }
        if (!Directory.Exists(full)) throw new FileNotFoundException("Not found: " + source);
        var root = new DirectoryInfo(full);
        items.Add(new Item(root.Name, true, root.LastWriteTime, null, full));
        var opts = new EnumerationOptions { RecurseSubdirectories = false, IgnoreInaccessible = true, AttributesToSkip = 0 };
        void Walk(DirectoryInfo dir, string rel)
        {
            foreach (var fsi in dir.EnumerateFileSystemInfos("*", opts))
            {
                var r = rel + "/" + fsi.Name;
                if (fsi is DirectoryInfo d)
                {
                    // Never follow junctions or folder symlinks (loops, double counting).
                    var link = CloudFiles.IsLink(d);
                    items.Add(new Item(r, true, d.LastWriteTime, null, d.FullName, Link: link));
                    if (!link) Walk(d, r);
                }
                else if (skip is null || !string.Equals(fsi.FullName, skip, StringComparison.OrdinalIgnoreCase))
                    items.Add(FileItem(r, (FileInfo)fsi));
            }
        }
        Walk(root, root.Name);
        return new Plan(source, items, null);
    }

    private static Item FileItem(string rel, FileInfo f) =>
        new(rel, false, f.LastWriteTime, () => ArchivePath.OpenFile(f.FullName), f.FullName, Size: f.Length);

    // ------------------------------------------------------------------ copy / move

    /// <summary>
    /// Copies (or moves) each source into the destination folder: a file-system folder (created if
    /// missing), a folder inside an archive, or the root of an archive (destZip with destInner "").
    /// </summary>
    public void Transfer(IReadOnlyList<string> sources, string dest, bool move, Action<string, Exception> error, string? destZipOverride = null)
    {
        string? destZip = destZipOverride;
        var destInner = "";
        if (destZip is null && ArchivePath.TrySplit(dest, out var z, out var di)) { destZip = z; destInner = di; }
        if (destZip is not null) WillWrite(destZip);

        var plans = new List<Plan>();
        foreach (var s in sources)
        {
            try
            {
                if (move && ArchivePath.TrySplit(s, out var sz, out var si) && si.Length > 0) WillWrite(sz, "; copy instead of moving");
            }
            catch (Exception ex)
            {
                error(s, ex);
                continue;
            }
            plans.Add(new Plan(s, [], null));
        }
        // Collected after all archives to be written are known: they are read through their handles.
        for (var i = 0; i < plans.Count; i++)
        {
            var s = plans[i].Source;
            try
            {
                plans[i] = Collect(s, destZip is null ? null : Full(destZip));
                CheckNotInside(s, plans[i].Items, destZip, destInner, dest, move);
                // Refuse a source with an entry that would land outside the destination before writing any of it.
                if (destZip is null) foreach (var it in plans[i].Items) ArchivePath.SafeJoin(dest, it.Rel);
            }
            catch (Exception ex)
            {
                plans[i] = new Plan(s, [], null) { Failed = true, Done = true };
                error(s, ex);
            }
        }
        plans.RemoveAll(p => p.Done);

        var total = plans.Sum(p => p.Items.Count(i => !i.IsDir));
        var done = 0;

        void Fail(Plan p, Exception ex)
        {
            if (p.Failed) return;
            p.Failed = true;
            error(p.Source, ArchiveReaders.Translate(ex) ?? ex);
        }

        // One item, its content through open.
        void Put(Plan p, Item it, Func<Stream>? open)
        {
            if (!it.IsDir) Progress?.Invoke(it.Rel, done, total);
            if (it.Link && it.Entry is not null)
            {
                Warn?.Invoke($"Not copied (a link or device in the archive): {it.Entry.Name}");
                p.Skipped = true;
                done++;
                return;
            }
            var wrote = destZip is not null ? WriteToArchive(Handle(destZip), destZip, destInner, it, open, p) : WriteToFs(dest, it, open);
            // A link's content was not transferred: a move leaves the link where it is.
            if (it.Link && move) Warn?.Invoke($"Not moved (junction or link): {it.FsPath}");
            if (wrote && !it.Link) p.Written.Add(it);
            else p.Skipped = true;
            if (!it.IsDir) done++;
        }

        foreach (var plan in plans)
        {
            if (Stopping()) return;
            if (plan.Done) continue;
            if (plan.Archive is null)
            {
                plan.Done = true;
                try
                {
                    foreach (var it in plan.Items)
                    {
                        if (Stopping()) return;
                        Put(plan, it, it.Open);
                    }
                    if (move && destZip is null) DeleteSource(plan, error);
                }
                catch (OverwriteCancelledException) { throw; }
                catch (Exception ex) { Fail(plan, ex); }
                continue;
            }

            // Everything wanted from an archive that is only cheap to read in order: one pass over it, for all sources.
            var group = plans.Where(p => p.Archive == plan.Archive).ToList();
            var wanted = new Dictionary<int, List<(Plan Plan, Item Item)>>();
            foreach (var p in group)
            {
                p.Done = true;
                try
                {
                    foreach (var it in p.Items)
                    {
                        if (it.IsDir || it.Link) Put(p, it, null);
                        else
                        {
                            if (!wanted.TryGetValue(it.Entry!.Index, out var l)) wanted[it.Entry.Index] = l = new();
                            l.Add((p, it));
                        }
                    }
                }
                catch (OverwriteCancelledException) { throw; }
                catch (Exception ex) { Fail(p, ex); }
            }
            var (_, reader) = Source(plan.Archive);
            var pending = group.ToDictionary(p => p, p => p.Items.Count(i => !i.IsDir && !i.Link));
            try
            {
                ArchiveReaders.ReadInOrder(reader, wanted.Values.Select(l => l[0].Item.Entry!), (entry, open) =>
                {
                    var targets = wanted[entry.Index];
                    // The content can be read once; a source selected twice (a folder and a file in it) needs it again.
                    FileStream? copy = null;
                    foreach (var (p, it) in targets)
                    {
                        pending[p]--;
                        if (p.Failed) continue;
                        try
                        {
                            if (targets.Count == 1) Put(p, it, open);
                            else
                            {
                                if (copy is null)
                                {
                                    copy = TempCopy.Create();
                                    using var s = open();
                                    s.CopyTo(copy);
                                }
                                var c = copy;
                                Put(p, it, () => { c.Position = 0; return new KeepOpen(c); });
                            }
                        }
                        catch (OverwriteCancelledException) { throw; }
                        catch (Exception ex) { Fail(p, ex); }
                    }
                    copy?.Dispose();
                }, Stopping);
            }
            catch (OverwriteCancelledException) { throw; }
            // The archive is damaged from here on: what was not reached failed.
            catch (Exception ex) { foreach (var p in group.Where(p => pending[p] > 0)) Fail(p, ex); }
            if (Stopping()) return;
            if (move && destZip is null) foreach (var p in group) DeleteSource(p, error);
        }

        if (destZip is null) return;
        // Into an archive: the sources go once it is written. Those in the same archive are part of the same change.
        var into = Handle(destZip);
        bool Same(Plan p) => ArchivePath.TrySplit(p.Source, out var a, out var i) && i.Length > 0 && string.Equals(Full(a), Full(destZip), StringComparison.OrdinalIgnoreCase);
        if (move) foreach (var p in plans.Where(Same)) DeleteSource(p, error);
        into.Commit((source, name, ex) =>
        {
            foreach (var p in plans.Where(p => p.Source == source))
            {
                // Its entry is already marked as moved: writing the archive now would lose the file.
                if (move && Same(p)) throw new IOException($"Not moved, {name} could not be read: {ex.Message}", ex);
                p.Failed = true;
            }
            error(name, ex.Message.Contains(ArchivePath.Leaf(name), StringComparison.OrdinalIgnoreCase) ? ex : new IOException($"{name}: {ex.Message}", ex));
        }, Progress, Stopping);
        if (Stopping()) return;
        if (move) foreach (var p in plans.Where(p => !Same(p))) DeleteSource(p, error);
    }

    /// <summary>Moved: the source goes, except what was skipped (and the folders that still hold it).</summary>
    private void DeleteSource(Plan plan, Action<string, Exception> error)
    {
        if (plan.Failed) return;
        try
        {
            if (plan.Skipped) DeleteMoved(plan.Source, plan.Written);
            else Delete(plan.Source);
        }
        catch (Exception ex) { error(plan.Source, ex); }
    }

    private static void CheckNotInside(string source, List<Item> items, string? destZip, string destInner, string dest, bool move)
    {
        if (items.Count == 0) return;
        string Norm(string p) => p.Replace('/', '\\').TrimEnd('\\') + "\\";
        var target = destZip is null ? Full(dest) : ArchivePath.Virtual(Full(destZip), destInner);
        var fromArchive = ArchivePath.TrySplit(source, out var sz, out var si) && si.Length > 0;
        var src = fromArchive
            ? ArchivePath.Virtual(Full(sz), si)
            : Full(source);
        var srcParent = src.Replace('/', '\\').TrimEnd('\\');
        srcParent = srcParent[..Math.Max(0, srcParent.LastIndexOf('\\'))];
        // Onto itself: a copy would gain nothing and a move would delete what it just wrote.
        if (string.Equals(Norm(srcParent), Norm(target), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"Source and destination are the same: {source}");
        // A folder on disk can be packed into an archive inside it (Collect leaves the archive out); moving it there
        // would delete the archive with the folder.
        if (destZip is not null && !fromArchive && !move) return;
        if (items[0].IsDir && Norm(target).StartsWith(Norm(src), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"Cannot copy a folder into itself: {source}");
    }

    /// <summary>The choice for an existing target; throws on Cancel.</summary>
    private bool MayOverwrite(string target, Item it, ItemFacts existing)
    {
        var choice = Overwrites.Decide(target, new ItemFacts(it.Size, it.Time), existing);
        if (choice == OverwriteChoice.Cancel) throw new OverwriteCancelledException();
        return choice == OverwriteChoice.Overwrite;
    }

    /// <summary>Writes one item into an archive; false when an existing entry was kept (skipped).</summary>
    private bool WriteToArchive(IArchiveHandle h, string zip, string destInner, Item it, Func<Stream>? open, Plan plan)
    {
        var name = (destInner.Length > 0 ? destInner + "/" : "") + it.Rel;
        if (it.IsDir)
        {
            if (!h.IsFolder(name)) h.Write(name, it.Time, null, plan.Source);
            return true;
        }
        if (h.Find(name) is { IsFolder: false } old
            && !MayOverwrite(ArchivePath.Virtual(zip, name), it, new ItemFacts(old.Size < 0 ? null : old.Size, old.Time ?? DateTimeOffset.MinValue)))
            return false;
        if (h.Staged && plan.Archive is not null)
        {
            // Written later, when this pass over the source archive is over: kept in a temporary file until then.
            var copy = TempCopy.Create();
            _copies.Add(copy);
            using (var s = open!()) s.CopyTo(copy);
            open = () => { copy.Position = 0; return new KeepOpen(copy); };
        }
        h.Write(name, it.Time, open, plan.Source);
        return true;
    }

    /// <summary>Writes one item to the file system; false when an existing file was kept (skipped).</summary>
    private bool WriteToFs(string dest, Item it, Func<Stream>? open)
    {
        var target = ArchivePath.SafeJoin(dest, it.Rel);
        if (it.IsDir)
        {
            Directory.CreateDirectory(target);
            return true;
        }
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(target)!);
        if (it.FsPath is not null && string.Equals(Full(it.FsPath), Full(target), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Source and destination are the same file: " + target);
        if (File.Exists(target) && !MayOverwrite(target, it, ItemFacts.Of(new FileInfo(target)))) return false;
        if (it.FsPath is not null)
        {
            File.Copy(it.FsPath, target, overwrite: true);
            return true;
        }
        using (var input = open!())
        {
            // An existing file is replaced only once the new content is there: the archive may be damaged.
            var file = File.Exists(target) ? $"{target}.{Guid.NewGuid():N}.tmp" : target;
            var output = new FileStream(file, FileMode.Create, FileAccess.Write, FileShare.None);
            try
            {
                using (output) input.CopyTo(output);
                if (file != target) File.Move(file, target, overwrite: true);
            }
            catch
            {
                // Half a file must not look like the whole one.
                try { File.Delete(file); } catch { /* the error itself is reported */ }
                throw;
            }
        }
        ArchivePath.WriteMotw(target, it.Motw);
        try { File.SetLastWriteTime(target, it.Time.LocalDateTime); } catch { /* keep the copy */ }
        return true;
    }

    /// <summary>
    /// After a move with skipped items: deletes only the items written (files first, then folders left empty),
    /// so what was skipped stays where it was.
    /// </summary>
    private void DeleteMoved(string source, List<Item> written)
    {
        if (ArchivePath.TrySplit(source, out var zip, out var inner) && inner.Length > 0)
        {
            var h = Handle(zip);
            var parent = ArchivePath.ParentOf(inner);
            string Name(Item it) => (parent.Length > 0 ? parent + "/" : "") + it.Rel;
            foreach (var it in written.Where(i => !i.IsDir))
                if (h.Find(Name(it)) is { IsFolder: false } e) h.Delete(e);
            foreach (var it in written.Where(i => i.IsDir).OrderByDescending(i => i.Rel.Length))
            {
                // Only folder entries left below it: nothing was skipped there.
                var left = h.Under(Name(it)).ToList();
                if (left.All(e => e.IsFolder)) foreach (var e in left) h.Delete(e);
            }
            return;
        }
        foreach (var it in written.Where(i => !i.IsDir && i.FsPath is not null)) File.Delete(it.FsPath!);
        foreach (var it in written.Where(i => i.IsDir && i.FsPath is not null).OrderByDescending(i => i.FsPath!.Length))
            if (Directory.Exists(it.FsPath) && !Directory.EnumerateFileSystemEntries(it.FsPath!).Any()) Directory.Delete(it.FsPath!);
    }

    // ------------------------------------------------------------------ delete / rename / folder

    /// <summary>Deletes a file-system item or everything at and below a path inside an archive.</summary>
    public void Delete(string path)
    {
        if (ArchivePath.TrySplit(path, out var zip, out var inner) && inner.Length > 0)
        {
            WillWrite(zip);
            var h = Handle(zip);
            var victims = h.Under(inner).ToList();
            if (victims.Count == 0) throw new FileNotFoundException("Not found: " + path);
            foreach (var e in victims) h.Delete(e);
            // Keep the parent folder visible when it is left empty and only existed implicitly.
            var parent = ArchivePath.ParentOf(inner);
            if (parent.Length > 0 && !h.IsFolder(parent)) h.Write(parent, DateTimeOffset.Now, null, path);
            return;
        }
        var full = Full(path);
        if (Directory.Exists(full)) Directory.Delete(full, recursive: true);
        else if (File.Exists(full)) File.Delete(full);
        else throw new FileNotFoundException("Not found: " + path);
    }

    public void Rename(string path, string newName)
    {
        if (!ArchivePath.TrySplit(path, out var zip, out var inner) || inner.Length == 0)
            throw new InvalidOperationException("Not a path inside an archive: " + path);
        if (newName.Length == 0 || newName.IndexOfAny(['/', '\\']) >= 0) throw new ArgumentException("Invalid name: " + newName);
        WillWrite(zip);
        var h = Handle(zip);
        var parent = ArchivePath.ParentOf(inner);
        var to = (parent.Length > 0 ? parent + "/" : "") + newName;
        if (!string.Equals(to, inner, StringComparison.OrdinalIgnoreCase) && (h.Find(to) is not null || h.IsFolder(to)))
            throw new IOException("Already exists: " + ArchivePath.Virtual(zip, to));
        var entries = h.Under(inner).ToList();
        if (entries.Count == 0) throw new FileNotFoundException("Not found: " + path);
        foreach (var e in entries) h.Rename(e, to + e.Name[inner.Length..]);
    }

    public void NewFolder(string path)
    {
        if (!ArchivePath.TrySplit(path, out var zip, out var inner) || inner.Length == 0)
            throw new InvalidOperationException("Not a path inside an archive: " + path);
        WillWrite(zip);
        var h = Handle(zip);
        if (h.Find(inner) is not null || h.IsFolder(inner)) throw new IOException("Already exists: " + path);
        h.Write(inner, DateTimeOffset.Now, null, path);
    }

    /// <summary>
    /// The children of an archive's root as sources, for unpacking a whole archive. Only a file that
    /// <see cref="ArchivePath.TrySplit"/> takes for an archive: the sources are paths into it, and Transfer must
    /// read them back as entries. Otherwise a hostile entry such as "../x" would read as the archive's own
    /// folder (C:\dir\foo.jar\.. is C:\dir), which would then be copied. Such entries ("." and ".." first)
    /// stay in the list, so Transfer reports them as unsafe (<see cref="ArchivePath.SafeJoin"/>).
    /// </summary>
    public List<string> RootItems(string zip)
    {
        var full = Full(zip);
        if (!ArchivePath.TrySplit(full, out var z, out var inner) || inner.Length > 0
            || !string.Equals(z, full, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Not a supported archive: " + zip);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var e in Source(full).Index.Items)
        {
            var n = e.Name.TrimStart('/');
            var i = n.IndexOf('/');
            var first = i < 0 ? n : n[..i];
            if (first.Length > 0) names.Add(first);
        }
        return names.Select(n => ArchivePath.Virtual(full, n)).ToList();
    }

    /// <summary>Writes the changes still staged (deleted, renamed, moved out); without it they are discarded.</summary>
    public void Complete(Action<string, Exception> error)
    {
        if (Stopping()) return;
        foreach (var h in _handles.Values) h.Commit((_, name, ex) => error(name, ex), Progress, Stopping);
    }

    public void Dispose()
    {
        List<Exception>? errors = null;
        foreach (var d in _handles.Values.Cast<IDisposable>().Concat(_sources.Values.Select(s => s.Reader)).Concat(_copies))
        {
            try { d.Dispose(); }
            catch (Exception ex) { (errors ??= new()).Add(ex); }
        }
        _handles.Clear();
        _sources.Clear();
        _copies.Clear();
        if (errors is not null) throw new AggregateException("Writing the archive failed.", errors);
    }
}
