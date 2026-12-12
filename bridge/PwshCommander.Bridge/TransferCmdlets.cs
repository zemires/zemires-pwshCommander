using System.Diagnostics;
using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// Base of Copy-PcItem and Move-PcItem: file-system copy and move whose existing targets are asked about in
/// the app, file by file (Overwrite / Skip / Overwrite all / Skip all / Cancel), or overwritten with -Force.
/// The destination works as for Copy-Item -Recurse: an existing folder receives the items; otherwise one item
/// gets that path (copy or move under a new name), several items a new folder of that name.
/// </summary>
public abstract class PcTransferCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "Path", "FullName")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    public string Destination { get; set; } = "";

    /// <summary>Overwrite existing files without asking.</summary>
    [Parameter]
    public SwitchParameter Force { get; set; }

    /// <summary>Shared with the caller (Start-PcJob): carries -Force, "all" answers and the job's name.</summary>
    [Parameter(DontShow = true)]
    public OverwritePolicy? Policy { get; set; }

    private readonly List<string> _sources = [];
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private long _lastProgress = -1000;
    protected OverwritePolicy Overwrites = null!;

    protected abstract string Activity { get; }

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            try { _sources.Add(FileSystemPath(p)); }
            catch (Exception ex) { Fail(p, ex); }
        }
    }

    protected override void EndProcessing()
    {
        Overwrites = Policy ?? new OverwritePolicy();
        if (Force) Overwrites.Force = true;
        Overwrites.Stopping = () => Stopping;
        string dest;
        try { dest = FileSystemPath(Destination); }
        catch (Exception ex)
        {
            Fail(Destination, ex);
            return;
        }
        if (_sources.Count == 0) return;
        try
        {
            var destIsDir = Directory.Exists(dest);
            if (!destIsDir && _sources.Count > 1)
            {
                Directory.CreateDirectory(dest);
                destIsDir = true;
            }
            var pairs = new List<(string src, string dst)>();
            foreach (var s in _sources)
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

    private string FileSystemPath(string path)
    {
        var p = SessionState.Path.GetUnresolvedProviderPathFromPSPath(path, out var provider, out _);
        if (provider.Name != "FileSystem")
            throw new ArgumentException($"{MyInvocation.MyCommand.Name} works on files and folders; for the {provider.Name} provider use Copy-Item or Move-Item: {path}");
        return System.IO.Path.GetFullPath(p);
    }

    protected void Fail(string target, Exception ex)
    {
        if (ex is AggregateException { InnerExceptions.Count: 1 } a) ex = a.InnerExceptions[0];
        var category = ex is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ErrorCategory.WriteError;
        WriteError(new ErrorRecord(ex, "PcTransfer", category, target));
    }

    /// <summary>The user answered Cancel: the rest is left alone and the command fails ($? false).</summary>
    protected void Cancelled(OverwriteCancelledException ex) =>
        WriteError(new ErrorRecord(ex, "PcTransferCancelled", ErrorCategory.OperationStopped, null));

    protected void Report(string status, string current, int percent, bool force = false)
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
    protected bool ShouldOverwrite(string src, string dst)
    {
        var choice = Overwrites.Decide(dst, ItemFacts.Of(new FileInfo(src)), ItemFacts.Of(new FileInfo(dst)));
        if (choice == OverwriteChoice.Cancel) throw new OverwriteCancelledException();
        return choice == OverwriteChoice.Overwrite;
    }

    // ------------------------------------------------------------------ copying (also moves across volumes)

    private sealed record Work(string Src, string Dst, bool IsDir, long Size);

    private static readonly EnumerationOptions Children = new() { RecurseSubdirectories = false, IgnoreInaccessible = false, AttributesToSkip = 0 };

    /// <summary>
    /// Copies files and folder trees, merging into existing folders and asking about existing files. Progress
    /// follows the bytes; files of 32 MB and more are streamed, so a stop takes effect within the file (the
    /// partial file is removed). Returns the sources that were copied completely (nothing skipped or failed).
    /// </summary>
    protected HashSet<string> CopyTrees(List<(string src, string dst)> pairs)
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
                        if (!ShouldOverwrite(w.Src, w.Dst))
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
                if ((d.Attributes & FileAttributes.ReparsePoint) == 0) Walk(d, target, work);
                else WriteWarning($"Not followed (junction or link): {d.FullName}");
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

    private static string Size(long n) =>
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
            if (CopyTrees([(src, dst)]).Contains(src) && !Stopping) Directory.Delete(src, recursive: true);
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
