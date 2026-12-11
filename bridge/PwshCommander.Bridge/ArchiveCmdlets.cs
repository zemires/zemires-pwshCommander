using System.Diagnostics;
using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// Base of the cmdlets the app types for operations that involve zip archives. Paths may point into an
/// archive (C:\dir\backup.zip\sub\file.txt) or be ordinary file-system paths, relative to the location.
/// </summary>
public abstract class PcArchiveCmdlet : PSCmdlet
{
    private readonly Stopwatch _progressClock = Stopwatch.StartNew();
    private long _lastProgress = -1000;

    protected string Resolve(string path) => SessionState.Path.GetUnresolvedProviderPathFromPSPath(path);

    internal ArchiveOps NewOps(string activity)
    {
        // Ctrl+C sets Stopping; operations end between files and still write a consistent archive.
        var ops = new ArchiveOps { Stopping = () => Stopping };
        ops.Progress = (item, done, total) =>
        {
            // Every file would flood the host; the app redraws bars at most every 120 ms anyway.
            var now = _progressClock.ElapsedMilliseconds;
            if (now - _lastProgress < 100) return;
            _lastProgress = now;
            WriteProgress(new ProgressRecord(1, activity, $"{done} of {total} files")
            {
                CurrentOperation = item,
                PercentComplete = total == 0 ? 0 : Math.Min(100, done * 100 / total),
            });
        };
        return ops;
    }

    internal void Done(string activity) =>
        WriteProgress(new ProgressRecord(1, activity, "Done") { RecordType = ProgressRecordType.Completed });

    protected void Fail(string target, Exception ex, string id = "PcArchive") =>
        WriteError(new ErrorRecord(ex is AggregateException { InnerExceptions.Count: 1 } a ? a.InnerExceptions[0] : ex, id, ErrorCategory.WriteError, target));

    /// <summary>Runs an operation; writing the archives (on dispose) can fail too.</summary>
    internal void Run(string activity, Action<ArchiveOps> body)
    {
        try
        {
            using var ops = NewOps(activity);
            body(ops);
        }
        catch (Exception ex) { Fail(activity, ex); }
        finally { Done(activity); }
    }
}

/// <summary>Copies files and folders into a folder; source and destination may be inside zip archives.</summary>
[Cmdlet(VerbsCommon.Copy, "PcArchiveItem")]
public sealed class CopyPcArchiveItemCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("PSPath", "Path")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    public string Destination { get; set; } = "";

    protected override void EndProcessing()
    {
        var sources = LiteralPath.Select(Resolve).ToList();
        var dest = Resolve(Destination);
        Run("Copying", ops => ops.Transfer(sources, dest, move: false, (s, ex) => Fail(s, ex)));
    }
}

/// <summary>Moves files and folders into a folder; source and destination may be inside zip archives.</summary>
[Cmdlet(VerbsCommon.Move, "PcArchiveItem")]
public sealed class MovePcArchiveItemCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("PSPath", "Path")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    public string Destination { get; set; } = "";

    protected override void EndProcessing()
    {
        var sources = LiteralPath.Select(Resolve).ToList();
        var dest = Resolve(Destination);
        Run("Moving", ops => ops.Transfer(sources, dest, move: true, (s, ex) => Fail(s, ex)));
    }
}

/// <summary>Deletes files and folders inside zip archives (or on disk). There is no Recycle Bin for entries.</summary>
[Cmdlet(VerbsCommon.Remove, "PcArchiveItem")]
public sealed class RemovePcArchiveItemCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("PSPath", "Path")]
    public string[] LiteralPath { get; set; } = [];

    protected override void EndProcessing() =>
        Run("Deleting", ops =>
        {
            foreach (var p in LiteralPath.Select(Resolve))
            {
                if (Stopping) return;
                try { ops.Delete(p); }
                catch (Exception ex) { Fail(p, ex); }
            }
        });
}

/// <summary>Renames a file or folder inside a zip archive.</summary>
[Cmdlet(VerbsCommon.Rename, "PcArchiveItem")]
public sealed class RenamePcArchiveItemCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("PSPath", "Path")]
    public string LiteralPath { get; set; } = "";

    [Parameter(Mandatory = true, Position = 1)]
    public string NewName { get; set; } = "";

    protected override void EndProcessing() => Run("Renaming", ops => ops.Rename(Resolve(LiteralPath), NewName));
}

/// <summary>Creates a folder inside a zip archive.</summary>
[Cmdlet(VerbsCommon.New, "PcArchiveFolder")]
public sealed class NewPcArchiveFolderCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public string Path { get; set; } = "";

    protected override void EndProcessing() => Run("New folder", ops => ops.NewFolder(Resolve(Path)));
}

/// <summary>Packs files and folders into a zip archive: created if missing, else added to (same names replaced).</summary>
[Cmdlet(VerbsData.Compress, "PcArchive")]
public sealed class CompressPcArchiveCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("PSPath", "Path")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    public string DestinationPath { get; set; } = "";

    protected override void EndProcessing()
    {
        var zip = Resolve(DestinationPath);
        if (Directory.Exists(zip))
        {
            Fail(zip, new IOException("A folder of that name exists: " + zip));
            return;
        }
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(zip)!);
        var sources = LiteralPath.Select(Resolve).ToList();
        Run("Packing", ops => ops.Transfer(sources, zip, move: false, (s, ex) => Fail(s, ex), destZipOverride: zip));
    }
}

/// <summary>Unpacks zip archives into a folder (created if missing); existing files are overwritten.</summary>
[Cmdlet(VerbsData.Expand, "PcArchive")]
public sealed class ExpandPcArchiveCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("PSPath", "Path")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter(Mandatory = true, Position = 1)]
    public string DestinationPath { get; set; } = "";

    protected override void EndProcessing()
    {
        var dest = Resolve(DestinationPath);
        Run("Unpacking", ops =>
        {
            var sources = new List<string>();
            foreach (var z in LiteralPath.Select(Resolve))
            {
                try { sources.AddRange(ops.RootItems(z)); }
                catch (Exception ex) { Fail(z, ex); }
            }
            ops.Transfer(sources, dest, move: false, (s, ex) => Fail(s, ex));
        });
    }
}

/// <summary>Opens a file inside a zip archive: extracts it to a temporary folder and opens it with its association.</summary>
[Cmdlet(VerbsLifecycle.Invoke, "PcArchiveItem")]
public sealed class InvokePcArchiveItemCommand : PcArchiveCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("PSPath", "Path")]
    public string LiteralPath { get; set; } = "";

    protected override void EndProcessing()
    {
        var path = Resolve(LiteralPath);
        if (!ArchivePath.TrySplit(path, out var zip, out var inner) || inner.Length == 0)
        {
            Fail(path, new InvalidOperationException("Not a file inside an archive: " + path));
            return;
        }
        // One folder per archive, so files that reference each other still do after extraction.
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA1.HashData(System.Text.Encoding.UTF8.GetBytes(zip.ToLowerInvariant())))[..12];
        var dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "pwshCommander", hash);
        string target;
        try { target = ArchivePath.SafeJoin(dir, inner); }
        catch (IOException ex)
        {
            Fail(path, ex);
            return;
        }
        var ok = true;
        Run("Extracting", ops => ops.Transfer([path], System.IO.Path.GetDirectoryName(target)!, move: false, (s, ex) => { ok = false; Fail(s, ex); }));
        if (!ok || !File.Exists(target)) return;
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true, WorkingDirectory = System.IO.Path.GetDirectoryName(target)! }); }
        catch (Exception ex) { Fail(target, ex); }
    }
}
