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
        // Entries that open directly are read only as far as needed; the others are decoded once and kept.
        using var reader = index.Sequential ? null : index.OpenReader();
        using var s = reader?.Open(item.Target ?? item) ?? ArchiveCache.Content(index, item, ReadWait);
        var size = reader is null ? s.Length : item.Size;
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
/// An archive opened for one operation, with a case-insensitive index of its entries. Archives that are
/// written open in Update mode (created if missing); ZipArchive rewrites them when disposed.
/// </summary>
internal sealed class ZipHandle : IDisposable
{
    public readonly string Path;
    public readonly ZipArchive Za;
    public readonly bool Writable;
    private readonly Dictionary<string, ZipArchiveEntry> _index = new(StringComparer.OrdinalIgnoreCase);

    public ZipHandle(string path, bool write)
    {
        Path = path;
        Writable = write;
        Za = write
            ? new ZipArchive(new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None), ZipArchiveMode.Update)
            : Archive.OpenRead(path);
        foreach (var e in Za.Entries) _index[e.FullName.Replace('\\', '/')] = e;
    }

    public ZipArchiveEntry? Find(string name) => _index.GetValueOrDefault(name);

    /// <summary>Entries at or below inner (its own "inner/" entry included), in archive order.</summary>
    public List<ZipArchiveEntry> Under(string inner)
    {
        var prefix = inner + "/";
        return _index.Where(kv => kv.Key.Equals(inner, StringComparison.OrdinalIgnoreCase) || kv.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            .Select(kv => kv.Value).ToList();
    }

    public bool IsFolder(string inner) =>
        inner.Length == 0 || _index.Keys.Any(k => k.StartsWith(inner + "/", StringComparison.OrdinalIgnoreCase));

    public void Delete(ZipArchiveEntry e)
    {
        _index.Remove(e.FullName.Replace('\\', '/'));
        e.Delete();
    }

    public ZipArchiveEntry Create(string name, DateTimeOffset time)
    {
        if (Find(name) is { } old) Delete(old);
        var e = Za.CreateEntry(name, CompressionLevel.Optimal);
        try { e.LastWriteTime = time; } catch { /* outside the zip date range (1980-2107) */ }
        _index[name] = e;
        return e;
    }

    public void Dispose() => Za.Dispose();
}

/// <summary>
/// Copy, move, delete, rename and folders across the file system and archives, used by the
/// *-PcArchiveItem cmdlets. Reports per item through the callbacks; one failing item does not stop the rest.
/// </summary>
internal sealed class ArchiveOps : IDisposable
{
    private readonly Dictionary<string, ZipHandle> _zips = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _write = new(StringComparer.OrdinalIgnoreCase);
    public Action<string, int, int>? Progress; // current item, done, total
    public Func<bool> Stopping = () => false;
    public Action<string>? Warn;
    /// <summary>Existing files and entries at the destination: asked about, unless -Force (see Overwrite).</summary>
    public OverwritePolicy Overwrites = new();

    /// <summary>A file or folder to transfer, with its path relative to the destination folder.</summary>
    // Entries of an archive carry the archive's Mark of the Web (Motw). Link: a junction or folder link, not followed.
    private sealed record Item(string Rel, bool IsDir, DateTimeOffset Time, Func<Stream>? Open, string? FsPath, string? Motw = null, long? Size = null, bool Link = false);

    /// <summary>Declare the archives that will be written before any is opened (one handle per file).</summary>
    public void WillWrite(string zip) => _write.Add(System.IO.Path.GetFullPath(zip));

    private ZipHandle Zip(string zip)
    {
        zip = System.IO.Path.GetFullPath(zip);
        if (!_zips.TryGetValue(zip, out var h)) _zips[zip] = h = new ZipHandle(zip, _write.Contains(zip));
        return h;
    }

    // ------------------------------------------------------------------ sources

    private List<Item> Collect(string source, string? skip)
    {
        var items = new List<Item>();
        if (ArchivePath.TrySplit(source, out var zip, out var inner) && inner.Length > 0)
        {
            var h = Zip(zip);
            var leaf = ArchivePath.Leaf(inner);
            var motw = ArchivePath.ReadMotw(zip);
            if (h.Find(inner) is { } file && !inner.EndsWith('/'))
            {
                items.Add(new Item(leaf, false, file.LastWriteTime, Opener(h, file), null, motw, file.Length));
                return items;
            }
            if (!h.IsFolder(inner)) throw new FileNotFoundException("Not found: " + source);
            items.Add(new Item(leaf, true, DateTimeOffset.Now, null, null));
            foreach (var e in h.Under(inner))
            {
                var rel = e.FullName.Replace('\\', '/')[(inner.Length + 1)..];
                if (rel.Length == 0) continue;
                var isDir = rel.EndsWith('/');
                items.Add(new Item(leaf + "/" + rel.TrimEnd('/'), isDir, e.LastWriteTime, isDir ? null : Opener(h, e), null, motw, isDir ? null : e.Length));
            }
            return items;
        }

        var full = System.IO.Path.GetFullPath(source);
        if (File.Exists(full))
        {
            items.Add(FileItem(System.IO.Path.GetFileName(full), new FileInfo(full)));
            return items;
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
        return items;
    }

    private static Item FileItem(string rel, FileInfo f) =>
        new(rel, false, f.LastWriteTime, () => new FileStream(f.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete), f.FullName, Size: f.Length);

    /// <summary>
    /// An entry of an archive that is also written in this operation is buffered first: ZipArchive in
    /// Update mode does not stream one entry into another.
    /// </summary>
    private static Func<Stream> Opener(ZipHandle h, ZipArchiveEntry e) => () =>
    {
        if (!h.Writable) return e.Open();
        var ms = new MemoryStream();
        using (var s = e.Open()) s.CopyTo(ms);
        ms.Position = 0;
        return ms;
    };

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
        if (move)
            foreach (var s in sources)
                if (ArchivePath.TrySplit(s, out var sz, out var si) && si.Length > 0) WillWrite(sz);

        var plans = new List<(string source, List<Item> items)>();
        foreach (var s in sources)
        {
            try
            {
                var items = Collect(s, destZip is null ? null : System.IO.Path.GetFullPath(destZip));
                CheckNotInside(s, items, destZip, destInner, dest);
                // Refuse a source with an entry that would land outside the destination before writing any of it.
                if (destZip is null) foreach (var it in items) ArchivePath.SafeJoin(dest, it.Rel);
                plans.Add((s, items));
            }
            catch (Exception ex) { error(s, ex); }
        }

        var total = plans.Sum(p => p.items.Count(i => !i.IsDir));
        var done = 0;
        foreach (var (source, items) in plans)
        {
            if (Stopping()) return;
            var written = new List<Item>();
            var skipped = false;
            try
            {
                foreach (var it in items)
                {
                    if (Stopping()) return;
                    if (!it.IsDir) Progress?.Invoke(it.Rel, done, total);
                    var wrote = destZip is not null ? WriteToZip(Zip(destZip), destZip, destInner, it) : WriteToFs(dest, it);
                    // A link's content was not transferred: a move leaves the link where it is.
                    if (it.Link && move) Warn?.Invoke($"Not moved (junction or link): {it.FsPath}");
                    if (wrote && !it.Link) written.Add(it);
                    else skipped = true;
                    if (!it.IsDir) done++;
                }
                // Moved: the source goes, except what was skipped (and the folders that still hold it).
                if (move && !skipped) Delete(source);
                else if (move) DeleteMoved(source, written);
            }
            catch (OverwriteCancelledException) { throw; }
            catch (Exception ex) { error(source, ex); }
        }
    }

    private static void CheckNotInside(string source, List<Item> items, string? destZip, string destInner, string dest)
    {
        if (items.Count == 0) return;
        string Norm(string p) => p.Replace('/', '\\').TrimEnd('\\') + "\\";
        var target = destZip is null ? System.IO.Path.GetFullPath(dest) : ArchivePath.Virtual(System.IO.Path.GetFullPath(destZip), destInner);
        var src = ArchivePath.TrySplit(source, out var sz, out var si) && si.Length > 0
            ? ArchivePath.Virtual(System.IO.Path.GetFullPath(sz), si)
            : System.IO.Path.GetFullPath(source);
        var srcParent = src.Replace('/', '\\').TrimEnd('\\');
        srcParent = srcParent[..Math.Max(0, srcParent.LastIndexOf('\\'))];
        // Onto itself: a copy would gain nothing and a move would delete what it just wrote.
        if (string.Equals(Norm(srcParent), Norm(target), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"Source and destination are the same: {source}");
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
    private bool WriteToZip(ZipHandle h, string zip, string destInner, Item it)
    {
        var name = (destInner.Length > 0 ? destInner + "/" : "") + it.Rel;
        if (it.IsDir)
        {
            if (h.Find(name + "/") is null && !h.IsFolder(name)) h.Create(name + "/", it.Time);
            return true;
        }
        if (h.Find(name) is { } old && !MayOverwrite(ArchivePath.Virtual(zip, name), it, new ItemFacts(old.Length, old.LastWriteTime)))
            return false;
        // Opened before Create replaces an entry of the same name (sources in this archive are buffered).
        using var input = it.Open!();
        var e = h.Create(name, it.Time);
        using var output = e.Open();
        input.CopyTo(output);
        return true;
    }

    /// <summary>Writes one item to the file system; false when an existing file was kept (skipped).</summary>
    private bool WriteToFs(string dest, Item it)
    {
        var target = ArchivePath.SafeJoin(dest, it.Rel);
        if (it.IsDir)
        {
            Directory.CreateDirectory(target);
            return true;
        }
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(target)!);
        if (it.FsPath is not null && string.Equals(System.IO.Path.GetFullPath(it.FsPath), System.IO.Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Source and destination are the same file: " + target);
        if (File.Exists(target) && !MayOverwrite(target, it, ItemFacts.Of(new FileInfo(target)))) return false;
        if (it.FsPath is not null)
        {
            File.Copy(it.FsPath, target, overwrite: true);
            return true;
        }
        using (var input = it.Open!())
        using (var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None))
            input.CopyTo(output);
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
            var h = Zip(zip);
            var parent = ArchivePath.ParentOf(inner);
            string Name(Item it) => (parent.Length > 0 ? parent + "/" : "") + it.Rel;
            foreach (var it in written.Where(i => !i.IsDir))
                if (h.Find(Name(it)) is { } e) h.Delete(e);
            foreach (var it in written.Where(i => i.IsDir).OrderByDescending(i => i.Rel.Length))
            {
                // Only folder entries left below it: nothing was skipped there.
                var left = h.Under(Name(it));
                if (left.All(e => e.FullName.Replace('\\', '/').EndsWith('/'))) foreach (var e in left) h.Delete(e);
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
            var h = Zip(zip);
            var victims = h.Under(inner);
            if (victims.Count == 0) throw new FileNotFoundException("Not found: " + path);
            foreach (var e in victims) h.Delete(e);
            // Keep the parent folder visible when it is left empty and only existed implicitly.
            var parent = ArchivePath.ParentOf(inner);
            if (parent.Length > 0 && !h.IsFolder(parent) && h.Find(parent + "/") is null) h.Create(parent + "/", DateTimeOffset.Now);
            return;
        }
        var full = System.IO.Path.GetFullPath(path);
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
        var h = Zip(zip);
        var parent = ArchivePath.ParentOf(inner);
        var to = (parent.Length > 0 ? parent + "/" : "") + newName;
        if (!string.Equals(to, inner, StringComparison.OrdinalIgnoreCase) && (h.Find(to) is not null || h.IsFolder(to)))
            throw new IOException("Already exists: " + ArchivePath.Virtual(zip, to));
        var entries = h.Under(inner);
        if (entries.Count == 0) throw new FileNotFoundException("Not found: " + path);
        foreach (var e in entries)
        {
            var name = e.FullName.Replace('\\', '/');
            var newFull = to + name[inner.Length..];
            var ms = new MemoryStream();
            if (!name.EndsWith('/')) using (var s = e.Open()) s.CopyTo(ms);
            var time = e.LastWriteTime;
            h.Delete(e);
            var ne = h.Create(newFull, time);
            if (!newFull.EndsWith('/'))
            {
                ms.Position = 0;
                using var o = ne.Open();
                ms.CopyTo(o);
            }
        }
    }

    public void NewFolder(string path)
    {
        if (!ArchivePath.TrySplit(path, out var zip, out var inner) || inner.Length == 0)
            throw new InvalidOperationException("Not a path inside an archive: " + path);
        WillWrite(zip);
        var h = Zip(zip);
        if (h.Find(inner) is not null || h.IsFolder(inner)) throw new IOException("Already exists: " + path);
        h.Create(inner + "/", DateTimeOffset.Now);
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
        var full = System.IO.Path.GetFullPath(zip);
        if (!ArchivePath.TrySplit(full, out var z, out var inner) || inner.Length > 0
            || !string.Equals(z, full, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Not a zip archive: " + zip);
        var h = Zip(full);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var e in h.Za.Entries)
        {
            var n = e.FullName.Replace('\\', '/').TrimStart('/');
            var i = n.IndexOf('/');
            var first = i < 0 ? n : n[..i];
            if (first.Length > 0) names.Add(first);
        }
        return names.Select(n => ArchivePath.Virtual(full, n)).ToList();
    }

    public void Dispose()
    {
        List<Exception>? errors = null;
        foreach (var h in _zips.Values)
        {
            try { h.Dispose(); }
            catch (Exception ex) { (errors ??= new()).Add(ex); }
        }
        _zips.Clear();
        if (errors is not null) throw new AggregateException("Writing the archive failed.", errors);
    }
}
