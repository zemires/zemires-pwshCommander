// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// A path in a content store: the store, its provider's name, the store path (a full path for the file system, a
/// provider path without the drive otherwise) and the path as errors and overwrite questions show it
/// (<c>Mem:\in\a.txt</c>, or the file-system path).
/// </summary>
internal sealed record StorePath(IPcContentStore Store, string Provider, string Path, string Display)
{
    public bool IsFileSystem => Store is FileSystemStore;

    /// <summary>
    /// The safety checks (same item, folder into itself) ignore case in every store: a store cannot say whether it
    /// does, and refusing a case-sensitive store's distinct names is harmless, while missing a case-insensitive
    /// store's same item would copy it onto itself and then delete it.
    /// </summary>
    private const StringComparison Comparison = StringComparison.OrdinalIgnoreCase;

    /// <summary>
    /// Both paths in the same store, by provider name: a store registered again between resolving the paths and
    /// copying is still the same store.
    /// </summary>
    public bool SameStore(StorePath other) => string.Equals(Provider, other.Provider, StringComparison.OrdinalIgnoreCase);

    private string Trimmed => Path.TrimEnd('\\');

    /// <summary>The last name; '' for a drive or store root.</summary>
    public string Name => IsFileSystem ? System.IO.Path.GetFileName(Trimmed) : Trimmed[(Trimmed.LastIndexOf('\\') + 1)..];

    public StorePath Child(string name) => this with { Path = Join(Path, name), Display = Join(Display, name) };

    /// <summary>The folder above, or null at a root.</summary>
    public StorePath? Parent
    {
        get
        {
            string? parent = IsFileSystem ? System.IO.Path.GetDirectoryName(Trimmed) : Trimmed.LastIndexOf('\\') is var i and >= 0 ? Trimmed[..i] : null;
            if (string.IsNullOrEmpty(parent)) return null;
            var d = Display.TrimEnd('\\');
            var j = d.LastIndexOf('\\');
            var display = j < 0 ? d : d[..j];
            if (display.EndsWith(':')) display += "\\";
            return this with { Path = parent, Display = display };
        }
    }

    public bool SameAs(StorePath other) => SameStore(other) && string.Equals(Trimmed, other.Trimmed, Comparison);

    /// <summary>Below <paramref name="folder"/> in the same store.</summary>
    public bool Inside(StorePath folder) =>
        SameStore(folder) && (folder.Trimmed.Length == 0 ? Trimmed.Length > 0 : Trimmed.StartsWith(folder.Trimmed + "\\", Comparison));

    private static string Join(string parent, string name) => parent.Length == 0 ? name : parent.TrimEnd('\\') + "\\" + name;
}

/// <summary>
/// Copy-PcItem/Move-PcItem when a path is in a registered content store: the same tree walk, merging, overwrite
/// questions, byte progress and stop handling as between folders on disk, over <see cref="IPcContentStore"/> on
/// both sides (<see cref="FileSystemStore"/> for disk). Within one store each file is first offered to
/// <see cref="IPcContentStore.TryCopyWithin"/>. A move within one store is first offered to
/// <see cref="IPcContentStore.TryMoveWithin"/>, whole and then file by file; else it copies, then deletes from the source
/// what was copied.
/// </summary>
internal sealed class StoreTransfer(PcTransferCmdlet cmdlet)
{
    private sealed class Work(StorePath src, StorePath dst, bool isDir, long size, DateTime? time, bool link = false)
    {
        public StorePath Src { get; } = src;
        public StorePath Dst { get; } = dst;
        public bool IsDir { get; } = isDir;
        public long Size { get; } = size;
        public DateTime? Time { get; } = time;
        /// <summary>A junction or folder link on disk: created empty, not followed.</summary>
        public bool Link { get; } = link;
        /// <summary>Copied (a file) or created (a folder).</summary>
        public bool Done { get; set; }
        /// <summary>A file the store moved itself: gone from the source already.</summary>
        public bool Moved { get; set; }
        /// <summary>A folder this transfer created with <see cref="IPcContentStore.CreateFolder"/>.</summary>
        public bool Created { get; set; }
    }

    /// <summary>Created folders the destination store did not keep (empty ones in Blob Storage), for one warning.</summary>
    private readonly List<string> _notKept = [];

    private readonly List<Work> _work = [];
    private readonly List<(StorePath src, int first, int count)> _roots = [];
    private readonly int _thread = Environment.CurrentManagedThreadId;
    private bool _move;
    private long _total;
    private long _done;

    private CancellationToken Ct => cmdlet.Token;
    private bool Stopping => cmdlet.Stopping;

    /// <summary>Copies files and folder trees; returns the sources (store paths) copied completely.</summary>
    public HashSet<string> Copy(List<(StorePath src, StorePath dst)> pairs)
    {
        Plan(pairs);
        return Run();
    }

    /// <summary>
    /// Moves: what the store can move itself goes in one step; the rest is copied, then deleted. A folder on disk copied
    /// completely goes as a whole; any other
    /// source (a store's, or a folder on disk copied in part) loses exactly the files copied, then the folders left
    /// empty, bottom-up. A store's recursive delete would also remove what its walk could not see (names it cannot
    /// address) or what arrived during the copy. Skipped and failed files stay in the source, as do the folders
    /// holding them.
    /// </summary>
    public void Move(List<(StorePath src, StorePath dst)> pairs)
    {
        _move = true;
        HashSet<string> complete;
        OverwriteCancelledException? cancelled = null;
        try { complete = Copy(pairs.FindAll(p => !MovedWhole(p.src, p.dst))); }
        catch (OverwriteCancelledException ex)
        {
            cancelled = ex;
            complete = [];
        }
        foreach (var (src, first, count) in _roots)
        {
            if (Stopping) break;
            if (src.IsFileSystem && complete.Contains(src.Path))
            {
                try { src.Store.Delete(src.Path, recurse: true, Ct); }
                catch (OperationCanceledException) when (Stopping) { break; }
                catch (Exception ex) when (ex is not PipelineStoppedException) { cmdlet.Fail(src.Display, ex); }
            }
            else RemoveCopied(first, count);
        }
        if (cancelled is not null) throw cancelled;
    }

    /// <summary>
    /// A file or folder whose destination is free, moved by its store in one step. False: copy it, which also reports
    /// what is wrong with the paths.
    /// </summary>
    private bool MovedWhole(StorePath src, StorePath dst)
    {
        if (Stopping || src.IsFileSystem || !src.SameStore(dst) || src.SameAs(dst) || dst.Inside(src)) return false;
        try
        {
            if (src.Store.Stat(src.Path, Ct) is null || dst.Store.Stat(dst.Path, Ct) is not null) return false;
            cmdlet.Report("Moving", src.Name, 0);
            return src.Store.TryMoveWithin(src.Path, dst.Path, Ct);
        }
        catch (OperationCanceledException) when (Stopping) { return true; }
        catch (Exception ex) when (ex is not PipelineStoppedException)
        {
            cmdlet.Fail(src.Display, ex);
            return true;
        }
    }

    private void RemoveCopied(int first, int count)
    {
        var kept = new List<StorePath>();
        for (var i = first + count - 1; i >= first; i--)
        {
            if (Stopping) return;
            var w = _work[i];
            if (w.Moved) continue;
            if (!w.Done || (w.IsDir && kept.Any(k => k.Inside(w.Src))))
            {
                kept.Add(w.Src);
                continue;
            }
            try
            {
                // A folder only while the store still reports one: where a folder lasts only through its files (blob
                // prefixes), the path may now name a file of the same name that was never copied.
                if (w.IsDir && w.Src.Store.Stat(w.Src.Path, Ct) is not { IsFolder: true }) continue;
                w.Src.Store.Delete(w.Src.Path, recurse: false, Ct);
            }
            catch (OperationCanceledException) when (Stopping) { return; }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                kept.Add(w.Src);
                cmdlet.Fail(w.Src.Display, ex);
            }
        }
    }

    private void Plan(List<(StorePath src, StorePath dst)> pairs)
    {
        foreach (var (src, dst) in pairs)
        {
            if (Stopping) return;
            // A source whose walk fails (a folder it cannot read, names its store cannot address) is not copied at
            // all: its items planned so far are dropped.
            var planned = _work.Count;
            try
            {
                if (src.SameAs(dst)) throw new IOException("Source and destination are the same: " + src.Display);
                var e = src.Store.Stat(src.Path, Ct) ?? throw new ItemNotFoundException("Not found: " + src.Display);
                if (!e.IsFolder)
                {
                    _roots.Add((src, _work.Count, 1));
                    _work.Add(new Work(src, dst, false, e.Length, e.LastWriteUtc));
                    continue;
                }
                if (dst.Inside(src)) throw new InvalidOperationException($"Cannot {(_move ? "move" : "copy")} a folder into itself: " + src.Display);
                var first = _work.Count;
                _work.Add(new Work(src, dst, true, 0, null));
                Walk(src, dst);
                _roots.Add((src, first, _work.Count - first));
            }
            catch (OperationCanceledException) when (Stopping) { return; }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                _work.RemoveRange(planned, _work.Count - planned);
                cmdlet.Fail(src.Display, ex);
            }
        }
    }

    private void Walk(StorePath src, StorePath dst)
    {
        foreach (var e in src.Store.Children(src.Path, Ct))
        {
            if (Stopping) return;
            var s = src.Child(e.Name);
            var d = dst.Child(e.Name);
            if (e.IsFolder)
            {
                // Junctions and folder symlinks are not followed (loops, double counting).
                var link = s.IsFileSystem && FileSystemStore.IsLink(s.Path);
                _work.Add(new Work(s, d, true, 0, null, link));
                if (!link) Walk(s, d);
                else cmdlet.WriteWarning($"Not followed (junction or link): {s.Display}");
            }
            else _work.Add(new Work(s, d, false, e.Length, e.LastWriteUtc));
            if (_work.Count % 500 == 0) cmdlet.Report($"Counting… {_work.Count} items", e.Name, 0);
        }
    }

    private string Status() => $"{PcTransferCmdlet.Size(_done)} of {PcTransferCmdlet.Size(_total)}";
    private int Percent() => _total == 0 ? 0 : (int)(100 * _done / _total);

    private HashSet<string> Run()
    {
        _total = _work.Sum(w => w.Size);
        var complete = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (root, first, count) in _roots)
        {
            var ok = true;
            // Below a folder that could not be created nothing is copied (each child would fail the same way).
            StorePath? blocked = null;
            for (var i = first; i < first + count; i++)
            {
                if (Stopping) return complete;
                var w = _work[i];
                if (blocked is not null && w.Dst.Inside(blocked)) continue;
                try
                {
                    if (w.IsDir)
                    {
                        var at = w.Dst.Store.Stat(w.Dst.Path, Ct);
                        if (at is { IsFolder: false }) throw new IOException("A file of that name exists: " + w.Dst.Display);
                        if (at is null)
                        {
                            w.Dst.Store.CreateFolder(w.Dst.Path, Ct);
                            w.Created = true;
                        }
                        if (w.Link) ok = false;
                        else w.Done = true;
                        continue;
                    }
                    cmdlet.Report(Status(), w.Src.Name, Percent());
                    var existing = w.Dst.Store.Stat(w.Dst.Path, Ct);
                    if (existing is { IsFolder: true }) throw new IOException("A folder of that name exists: " + w.Dst.Display);
                    if (existing is not null)
                    {
                        if (w.Src.SameAs(w.Dst)) throw new IOException("Source and destination are the same file: " + w.Src.Display);
                        if (!cmdlet.ShouldOverwrite(w.Dst.Display, Facts(w.Size, w.Time), Facts(existing.Length, existing.LastWriteUtc)))
                        {
                            ok = false;
                            _done += w.Size;
                            continue;
                        }
                    }
                    CopyFile(w, existed: existing is not null);
                    w.Done = true;
                }
                catch (OverwriteCancelledException) { throw; }
                catch (OperationCanceledException) when (Stopping) { return complete; }
                catch (Exception ex) when (ex is not PipelineStoppedException)
                {
                    ok = false;
                    if (w.IsDir) blocked = w.Dst;
                    cmdlet.Fail(w.Src.Display, ex);
                }
            }
            if (!Kept(first, count)) ok = false;
            if (ok) complete.Add(root.Path);
        }
        if (_notKept.Count > 0)
            cmdlet.WriteWarning("empty folders are not kept by Blob Storage: " + _notKept[0] +
                                (_notKept.Count > 1 ? $" (and {_notKept.Count - 1} more)" : ""));
        cmdlet.Report(Status(), "", 100, force: true);
        return complete;
    }

    /// <summary>
    /// Whether every folder this root's copy created is still there once its files are in: a store without lasting
    /// empty folders (a flat Blob Storage account) keeps none that stayed empty. Such a folder counts as not copied,
    /// so a move leaves its source in place.
    /// </summary>
    private bool Kept(int first, int count)
    {
        var all = true;
        for (var i = first; i < first + count; i++)
        {
            var w = _work[i];
            if (!w.IsDir || !w.Created || w.Dst.IsFileSystem || Stopping) continue;
            try
            {
                if (w.Dst.Store.Stat(w.Dst.Path, Ct) is { IsFolder: true }) continue;
            }
            catch (Exception ex) when (ex is not PipelineStoppedException and not OperationCanceledException) { continue; }
            w.Done = false;
            all = false;
            _notKept.Add(w.Dst.Display);
        }
        return all;
    }

    private static ItemFacts Facts(long size, DateTime? utc) =>
        new(size, utc is { } t ? new DateTimeOffset(DateTime.SpecifyKind(t, DateTimeKind.Utc)) : null);

    internal const string StoreMotw = "[ZoneTransfer]\r\nZoneId=3\r\n";

    private void CopyFile(Work w, bool existed)
    {
        var start = _done;
        if (_move && !w.Src.IsFileSystem && w.Src.SameStore(w.Dst) && w.Src.Store.TryMoveWithin(w.Src.Path, w.Dst.Path, Ct))
        {
            w.Moved = true;
            _done = start + w.Size;
            return;
        }
        if (w.Src.SameStore(w.Dst) && w.Src.Store.TryCopyWithin(w.Src.Path, w.Dst.Path, Ct))
        {
            _done = start + w.Size;
            return;
        }
        var ok = false;
        try
        {
            using var input = w.Src.Store.OpenRead(w.Src.Path, Ct);
            // The length now, not the planned one: a file that grew since the walk would be cut off.
            var length = input.CanSeek ? input.Length : w.Size;
            w.Dst.Store.Write(w.Dst.Path, input, length, w.Time, n =>
            {
                Interlocked.Exchange(ref _done, start + Math.Min(n, w.Size));
                // WriteProgress only from the pipeline thread; a store may report from its own threads.
                if (Environment.CurrentManagedThreadId == _thread) cmdlet.Report(Status(), w.Src.Name, Percent());
            }, Ct);
            ok = true;
            // A file that came from a cloud store gets a Mark of the Web (Internet zone), as a browser download does,
            // so SmartScreen and Office's protected view treat it alike. Zone only: no URL of the source is kept.
            if (!w.Src.IsFileSystem && w.Dst.IsFileSystem)
            {
                ArchivePath.WriteMotw(w.Dst.Path, StoreMotw);
                // Writing the stream touches the file's time: the source's time is put back.
                if (w.Time is { } t) try { File.SetLastWriteTimeUtc(w.Dst.Path, DateTime.SpecifyKind(t, DateTimeKind.Utc)); } catch (IOException) { }
            }
        }
        finally
        {
            // A target that did not exist before goes again; an existing one stays as the store left it.
            if (!ok && !existed) try { w.Dst.Store.Delete(w.Dst.Path, recurse: false, CancellationToken.None); } catch { /* keep the error that stopped the copy */ }
        }
        _done = start + w.Size;
    }
}
