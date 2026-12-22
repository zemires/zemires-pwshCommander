// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// Base of Copy-PcItem and Move-PcItem: file-system copy and move whose existing targets are asked about in
/// the app, file by file (Overwrite / Skip / Overwrite all / Skip all / Cancel), or overwritten with -Force.
/// The destination works as for Copy-Item -Recurse: an existing folder receives the items; otherwise one item
/// gets that path (copy or move under a new name), several items a new folder of that name. Paths of a provider
/// with a registered content store (<see cref="PcContentStores"/>) work too, to and from disk and within the store
/// (<see cref="StoreTransfer"/>); between folders on disk nothing changes.
/// </summary>
public abstract class PcTransferCmdlet : PcTransferBase
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "Path", "FullName")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    public string Destination { get; set; } = "";

    private readonly List<StorePath> _sources = [];

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            try { _sources.Add(Resolve(p)); }
            catch (Exception ex) { Fail(p, ex); }
        }
    }

    protected override void EndProcessing()
    {
        InitPolicy();
        StorePath target;
        try { target = Resolve(Destination); }
        catch (Exception ex)
        {
            Fail(Destination, ex);
            return;
        }
        if (_sources.Count == 0) return;
        if (!target.IsFileSystem || _sources.Any(s => !s.IsFileSystem))
        {
            EndStores(target);
            return;
        }
        var dest = target.Path;
        var sources = _sources.ConvertAll(s => s.Path);
        try
        {
            var destIsDir = Directory.Exists(dest);
            if (!destIsDir && sources.Count > 1)
            {
                Directory.CreateDirectory(dest);
                destIsDir = true;
            }
            var pairs = new List<(string src, string dst)>();
            foreach (var s in sources)
            {
                var name = System.IO.Path.GetFileName(s.TrimEnd('\\'));
                if (name.Length == 0)
                {
                    Fail(s, new InvalidOperationException("Cannot copy or move a drive root: " + s));
                    continue;
                }
                pairs.Add((s, destIsDir ? System.IO.Path.Combine(dest, name) : dest));
            }
            if (!destIsDir && System.IO.Path.GetDirectoryName(dest) is { Length: > 0 } parent) Directory.CreateDirectory(parent);
            Transfer(pairs);
        }
        catch (OverwriteCancelledException ex) { Cancelled(ex); }
        catch (Exception ex) when (ex is not PipelineStoppedException) { Fail(dest, ex); }
        finally
        {
            WriteProgress(new ProgressRecord(1, Activity, "Done") { RecordType = ProgressRecordType.Completed });
        }
    }

    protected abstract void Transfer(List<(string src, string dst)> pairs);

    /// <summary>A transfer that involves a content store (on either side or both).</summary>
    private protected abstract void TransferStores(List<(StorePath src, StorePath dst)> pairs);

    /// <summary>The destination rules of <see cref="EndProcessing"/>, over content stores.</summary>
    private void EndStores(StorePath dest)
    {
        try
        {
            var ct = Token;
            var destIsDir = dest.Store.Stat(dest.Path, ct)?.IsFolder == true;
            if (!destIsDir && _sources.Count > 1)
            {
                dest.Store.CreateFolder(dest.Path, ct);
                destIsDir = true;
            }
            var pairs = new List<(StorePath src, StorePath dst)>();
            foreach (var s in _sources)
            {
                var name = s.Name;
                if (name.Length == 0)
                {
                    Fail(s.Display, new InvalidOperationException("Cannot copy or move a drive root: " + s.Display));
                    continue;
                }
                pairs.Add((s, destIsDir ? dest.Child(name) : dest));
            }
            if (!destIsDir && dest.Parent is { } parent && parent.Store.Stat(parent.Path, ct) is null) parent.Store.CreateFolder(parent.Path, ct);
            TransferStores(pairs);
        }
        catch (OverwriteCancelledException ex) { Cancelled(ex); }
        catch (OperationCanceledException) when (Stopping) { }
        catch (Exception ex) when (ex is not PipelineStoppedException) { Fail(dest.Display, ex); }
        finally
        {
            WriteProgress(new ProgressRecord(1, Activity, "Done") { RecordType = ProgressRecordType.Completed });
        }
    }

    /// <summary>
    /// A path as a store path: the file system (a full path), or a provider with a registered content store (its
    /// provider path, without the drive). Other providers are refused.
    /// </summary>
    private StorePath Resolve(string path)
    {
        var p = SessionState.Path.GetUnresolvedProviderPathFromPSPath(path, out var provider, out var drive);
        if (provider.Name == "FileSystem")
        {
            var full = System.IO.Path.GetFullPath(p);
            return new StorePath(FileSystemStore.Instance, provider.Name, full, full);
        }
        if (PcContentStores.TryGet(provider.Name, out var store))
        {
            var rel = p.Replace('/', '\\').Trim('\\');
            var root = (drive?.Root ?? "").Replace('/', '\\').Trim('\\');
            if (root.Length > 0 && (string.Equals(rel, root, StringComparison.OrdinalIgnoreCase) || rel.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase)))
                rel = rel[root.Length..].TrimStart('\\');
            else if (root.Length > 0) drive = null;
            var display = drive is null ? $"{provider.Name}::{p}" : $"{drive.Name}:\\{rel}";
            return new StorePath(store, provider.Name, p.Replace('/', '\\').Trim('\\'), display);
        }
        throw new ArgumentException($"{MyInvocation.MyCommand.Name} works on files and folders; for the {provider.Name} provider use Copy-Item or Move-Item: {path}");
    }
}

/// <summary>
/// The copy engine of Copy-PcItem, Move-PcItem and Sync-PcFolder: the overwrite policy (-Force, the app's
/// questions), progress, stopping and <see cref="CopyTrees"/>.
/// </summary>
public abstract class PcTransferBase : PSCmdlet
{
    /// <summary>Overwrite existing files without asking.</summary>
    [Parameter]
    public SwitchParameter Force { get; set; }

    /// <summary>Shared with the caller (Start-PcJob): carries -Force, "all" answers and the job's name.</summary>
    [Parameter(DontShow = true)]
    public OverwritePolicy? Policy { get; set; }

    private readonly CancellationTokenSource _cts = new();
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private long _lastProgress = -1000;
    protected OverwritePolicy Overwrites = null!;

    protected abstract string Activity { get; }

    /// <summary>Cancelled when the command is stopped: passed to every content-store call.</summary>
    internal CancellationToken Token => _cts.Token;

    protected override void StopProcessing() => _cts.Cancel();

    /// <summary>Sets <see cref="Overwrites"/> from -Policy and -Force; call first in EndProcessing.</summary>
    protected void InitPolicy()
    {
        Overwrites = Policy ?? new OverwritePolicy();
        if (Force) Overwrites.Force = true;
        Overwrites.Stopping = () => Stopping;
    }

    protected internal void Fail(string target, Exception ex)
    {
        if (ex is AggregateException { InnerExceptions.Count: 1 } a) ex = a.InnerExceptions[0];
        var category = ex is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ErrorCategory.WriteError;
        WriteError(new ErrorRecord(ex, "PcTransfer", category, target));
    }

    /// <summary>The user answered Cancel: the rest is left alone and the command fails ($? false).</summary>
    protected void Cancelled(OverwriteCancelledException ex) =>
        WriteError(new ErrorRecord(ex, "PcTransferCancelled", ErrorCategory.OperationStopped, null));

    protected internal void Report(string status, string current, int percent, bool force = false)
    {
        var now = _clock.ElapsedMilliseconds;
        if (!force && now - _lastProgress < 200) return;
        _lastProgress = now;
        WriteProgress(new ProgressRecord(1, Activity, status) { CurrentOperation = current, PercentComplete = Math.Clamp(percent, 0, 100) });
    }

    protected static bool Same(string a, string b) =>
        string.Equals(a.TrimEnd('\\'), b.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);

    protected static bool Inside(string path, string folder) =>
        path.TrimEnd('\\').StartsWith(folder.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);

    /// <summary>Asks (or not) about an existing target file; throws on Cancel.</summary>
    protected bool ShouldOverwrite(string src, string dst) =>
        ShouldOverwrite(dst, ItemFacts.Of(new FileInfo(src)), ItemFacts.Of(new FileInfo(dst)));

    /// <summary>Asks (or not) about an existing target, shown as <paramref name="target"/>; throws on Cancel.</summary>
    internal bool ShouldOverwrite(string target, ItemFacts source, ItemFacts existing)
    {
        var choice = Overwrites.Decide(target, source, existing);
        if (choice == OverwriteChoice.Cancel) throw new OverwriteCancelledException();
        return choice == OverwriteChoice.Overwrite;
    }

    // ------------------------------------------------------------------ copying (also moves across volumes)

    private sealed record Work(string Src, string Dst, bool IsDir, long Size);

    /// <summary>Junctions and folder links the walks so far did not follow: a move must not delete a folder holding one.</summary>
    protected int LinksNotFollowed { get; private set; }

    private static readonly EnumerationOptions Children = new() { RecurseSubdirectories = false, IgnoreInaccessible = false, AttributesToSkip = 0 };

    /// <summary>
    /// Copies files and folder trees, merging into existing folders and asking about existing files. Progress
    /// follows the bytes; files of 32 MB and more are streamed, so a stop takes effect within the file (the
    /// partial file is removed). Returns the sources that were copied completely (nothing skipped or failed).
    /// Existing files in <paramref name="replace"/> (full paths) are overwritten without asking.
    /// </summary>
    protected HashSet<string> CopyTrees(List<(string src, string dst)> pairs, IReadOnlySet<string>? replace = null)
    {
        var work = new List<Work>();
        var roots = new List<(string src, int first, int count)>();
        foreach (var (src, dst) in pairs)
        {
            if (Stopping) return [];
            try
            {
                if (Same(src, dst)) throw new IOException("Source and destination are the same: " + src);
                if (File.Exists(src))
                {
                    roots.Add((src, work.Count, 1));
                    work.Add(new Work(src, dst, false, new FileInfo(src).Length));
                    continue;
                }
                if (!Directory.Exists(src)) throw new ItemNotFoundException("Not found: " + src);
                if (Inside(dst, src)) throw new InvalidOperationException("Cannot copy a folder into itself: " + src);
                var first = work.Count;
                work.Add(new Work(src, dst, true, 0));
                Walk(new DirectoryInfo(src), dst, work);
                roots.Add((src, first, work.Count - first));
            }
            catch (Exception ex) when (ex is not PipelineStoppedException) { Fail(src, ex); }
        }

        var total = work.Sum(w => w.Size);
        long done = 0;
        string Status() => $"{Size(done)} of {Size(total)}";
        int Percent() => total == 0 ? 0 : (int)(100 * done / total);
        var complete = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (root, first, count) in roots)
        {
            var ok = true;
            // Below a folder that could not be created nothing is copied (each child would fail the same way).
            string? blocked = null;
            for (var i = first; i < first + count; i++)
            {
                if (Stopping) return complete;
                var w = work[i];
                if (blocked is not null && Inside(w.Dst, blocked)) continue;
                try
                {
                    if (w.IsDir)
                    {
                        if (File.Exists(w.Dst)) throw new IOException("A file of that name exists: " + w.Dst);
                        Directory.CreateDirectory(w.Dst);
                        continue;
                    }
                    var leaf = System.IO.Path.GetFileName(w.Src);
                    Report(Status(), leaf, Percent());
                    if (Directory.Exists(w.Dst)) throw new IOException("A folder of that name exists: " + w.Dst);
                    if (File.Exists(w.Dst))
                    {
                        if (Same(w.Src, w.Dst)) throw new IOException("Source and destination are the same file: " + w.Src);
                        if (replace?.Contains(w.Dst) != true && !ShouldOverwrite(w.Src, w.Dst))
                        {
                            ok = false;
                            done += w.Size;
                            continue;
                        }
                    }
                    CopyFile(w, leaf, ref done, Status, Percent);
                }
                catch (OverwriteCancelledException) { throw; }
                catch (Exception ex) when (ex is not PipelineStoppedException)
                {
                    ok = false;
                    if (w.IsDir) blocked = w.Dst;
                    Fail(w.Src, ex);
                }
            }
            if (ok) complete.Add(root);
        }
        Report(Status(), "", 100, force: true);
        return complete;
    }

    private void Walk(DirectoryInfo dir, string dst, List<Work> work)
    {
        foreach (var fsi in dir.EnumerateFileSystemInfos("*", Children))
        {
            if (Stopping) return;
            var target = System.IO.Path.Combine(dst, fsi.Name);
            if (fsi is DirectoryInfo d)
            {
                work.Add(new Work(d.FullName, target, true, 0));
                // Junctions and folder symlinks are not followed (loops, double counting).
                if (!CloudFiles.IsLink(d)) Walk(d, target, work);
                else
                {
                    LinksNotFollowed++;
                    WriteWarning($"Not followed (junction or link): {d.FullName}");
                }
            }
            else work.Add(new Work(fsi.FullName, target, false, ((FileInfo)fsi).Length));
            if (work.Count % 500 == 0) Report($"Counting… {work.Count} items", fsi.Name, 0);
        }
    }

    private void CopyFile(Work w, string leaf, ref long done, Func<string> status, Func<int> percent)
    {
        if (w.Size < 32L << 20)
        {
            File.Copy(w.Src, w.Dst, overwrite: true);
            done += w.Size;
            return;
        }
        var ok = false;
        using (var input = new FileStream(w.Src, FileMode.Open, FileAccess.Read, FileShare.Read, 1, FileOptions.SequentialScan))
        {
            try
            {
                using (var output = new FileStream(w.Dst, FileMode.Create, FileAccess.Write, FileShare.None, 1))
                {
                    var buffer = new byte[4 << 20];
                    int n;
                    while ((n = input.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        if (Stopping) return;
                        output.Write(buffer, 0, n);
                        done += n;
                        Report(status(), leaf, percent());
                    }
                }
                ok = true;
            }
            finally
            {
                if (!ok) try { File.Delete(w.Dst); } catch { /* keep the error that stopped the copy */ }
            }
        }
        File.SetLastWriteTimeUtc(w.Dst, File.GetLastWriteTimeUtc(w.Src));
        File.SetAttributes(w.Dst, File.GetAttributes(w.Src));
    }

    internal static string Size(long n) =>
        n >= 1L << 30 ? $"{n / (double)(1L << 30):0.0} GB" : n >= 1 << 20 ? $"{n / (double)(1 << 20):0.0} MB" : n >= 1 << 10 ? $"{n / 1024.0:0} KB" : $"{n} B";
}

/// <summary>
/// Copies files and folders, asking in the app before each existing file is overwritten (-Force: never asks).
/// <example>Copy-PcItem a.txt,docs -Destination D:\backup</example>
/// </summary>
[Cmdlet(VerbsCommon.Copy, "PcItem")]
public sealed class CopyPcItemCommand : PcTransferCmdlet
{
    protected override string Activity => "Copying";

    protected override void Transfer(List<(string src, string dst)> pairs) => CopyTrees(pairs);

    private protected override void TransferStores(List<(StorePath src, StorePath dst)> pairs) => new StoreTransfer(this).Copy(pairs);
}

/// <summary>
/// Moves (or renames) files and folders, asking in the app before each existing file is overwritten
/// (-Force: never asks). A folder moved onto an existing folder is merged into it; skipped files stay behind.
/// <example>Move-PcItem *.log -Destination D:\logs</example>
/// </summary>
[Cmdlet(VerbsCommon.Move, "PcItem")]
public sealed class MovePcItemCommand : PcTransferCmdlet
{
    protected override string Activity => "Moving";

    private int _done;
    private int _total;

    private protected override void TransferStores(List<(StorePath src, StorePath dst)> pairs) => new StoreTransfer(this).Move(pairs);

    protected override void Transfer(List<(string src, string dst)> pairs)
    {
        _total = pairs.Count;
        foreach (var (src, dst) in pairs)
        {
            if (Stopping) return;
            try { MoveItem(src, dst); }
            catch (OverwriteCancelledException) { throw; }
            catch (Exception ex) when (ex is not PipelineStoppedException) { Fail(src, ex); }
            _done++;
        }
    }

    private void MoveItem(string src, string dst)
    {
        Report($"{_done} of {_total} items", System.IO.Path.GetFileName(src), _total == 0 ? 0 : 100 * _done / _total);
        var isFile = File.Exists(src);
        if (!isFile && !Directory.Exists(src)) throw new ItemNotFoundException("Not found: " + src);
        // Another case of the same name: a rename, not a conflict.
        var caseOnly = Same(src, dst) && !string.Equals(src.TrimEnd('\\'), dst.TrimEnd('\\'), StringComparison.Ordinal);
        if (Same(src, dst) && !caseOnly) throw new IOException("Source and destination are the same: " + src);
        if (!isFile && !caseOnly && Inside(dst, src)) throw new InvalidOperationException("Cannot move a folder into itself: " + src);

        if (isFile)
        {
            if (Directory.Exists(dst)) throw new IOException("A folder of that name exists: " + dst);
            if (File.Exists(dst) && !caseOnly)
            {
                if (!ShouldOverwrite(src, dst)) return;
                File.Move(src, dst, overwrite: true);
                return;
            }
            File.Move(src, dst);
            return;
        }

        if (caseOnly)
        {
            var temp = dst.TrimEnd('\\') + ".pcmove-" + Guid.NewGuid().ToString("N")[..8];
            Directory.Move(src, temp);
            Directory.Move(temp, dst);
            return;
        }
        if (File.Exists(dst)) throw new IOException("A file of that name exists: " + dst);
        if (Directory.Exists(dst))
        {
            Merge(src, dst);
            return;
        }
        try { Directory.Move(src, dst); }
        catch (IOException) when (!SameVolume(src, dst))
        {
            // Another volume: copy, then remove what was copied completely.
            var links = LinksNotFollowed;
            if (!CopyTrees([(src, dst)]).Contains(src) || Stopping) return;
            if (LinksNotFollowed == links) Directory.Delete(src, recursive: true);
            else WriteWarning($"Copied, but not deleted, because of the junctions or links in it: {src}");
        }
    }

    /// <summary>Moves a folder's contents into an existing folder; the source folder goes if nothing stayed behind.</summary>
    private void Merge(string src, string dst)
    {
        foreach (var fsi in new DirectoryInfo(src).EnumerateFileSystemInfos())
        {
            if (Stopping) return;
            try { MoveItem(fsi.FullName, System.IO.Path.Combine(dst, fsi.Name)); }
            catch (OverwriteCancelledException) { throw; }
            catch (Exception ex) when (ex is not PipelineStoppedException) { Fail(fsi.FullName, ex); }
        }
        if (!Directory.EnumerateFileSystemEntries(src).Any()) Directory.Delete(src);
    }

    private static bool SameVolume(string a, string b) =>
        string.Equals(System.IO.Path.GetPathRoot(a), System.IO.Path.GetPathRoot(b), StringComparison.OrdinalIgnoreCase);
}
