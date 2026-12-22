// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Management.Automation;
using System.Text;

namespace PwshCommander.Bridge;

/// <summary>One file Invoke-PcFfmpeg wrote, skipped, or (with -WhatIf) would write.</summary>
public sealed class PcMediaResult
{
    /// <summary>
    /// Converted, Replaced (-ReplaceOriginal: the original in the Recycle Bin), Larger (-SkipLarger, -ReplaceOriginal: not smaller,
    /// nothing written), Skipped (the target exists and the answer was Skip) or WhatIf.
    /// </summary>
    public string Status { get; init; } = "";
    public string Source { get; init; } = "";
    /// <summary>The file written (or that would be).</summary>
    public string Path { get; init; } = "";
    public long SourceLength { get; init; }
    /// <summary>The size written; null when nothing was.</summary>
    public long? Length { get; init; }
    /// <summary>The length of what is written (the cut, or the whole source), when known.</summary>
    public TimeSpan? Duration { get; init; }
    /// <summary>How long ffmpeg took.</summary>
    public TimeSpan? Elapsed { get; init; }
    /// <summary>The caller's description of the plan (remux, codecs…), passed through.</summary>
    public string Note { get; init; } = "";
    /// <summary>The ffmpeg command line, for reading or running by hand (the output is the real target).</summary>
    public string Command { get; init; } = "";
    public string Name => System.IO.Path.GetFileName(Path);
    public override string ToString() => $"{Status} {Path}";
}

/// <summary>Names and moves of the temporary files conversions write next to their target.</summary>
internal static class MediaTemp
{
    /// <summary>A hidden-ish name next to the target, with the target's extension (ffmpeg picks its muxer by it).</summary>
    internal static string Name(string target, string extension) =>
        System.IO.Path.Combine(
            System.IO.Path.GetDirectoryName(target)!,
            $".{System.IO.Path.GetFileNameWithoutExtension(target)}.{Guid.NewGuid().ToString("N")[..8]}.pctmp{extension}");

    internal static void Delete(string path)
    {
        try { File.Delete(path); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }
}

/// <summary>
/// Runs ffmpeg for each source, one after another (an encoder uses every core): writes to a temporary file next to
/// the target and moves it over the target when ffmpeg succeeds, with the source's dates. Progress comes from
/// ffmpeg's <c>-progress</c> (percent of <c>-Duration</c>, speed, time left); Ctrl+C or Stop-Job ends ffmpeg and
/// removes the partial file. Existing targets are asked about in the app before anything runs (-Force: never); a
/// source is never overwritten. The caller chooses the arguments: <c>-InputArguments</c> go before <c>-i</c>,
/// <c>-Arguments</c> after it. Takes the files as parameters or as objects with Source, Target, Arguments,
/// InputArguments, Duration and Note.
/// <example>Invoke-PcFfmpeg clip.mov clip.mp4 -Arguments '-c:v','libx264','-crf','23' -Duration 00:01:30 -FfmpegPath $ff</example>
/// </summary>
[Cmdlet(VerbsLifecycle.Invoke, "PcFfmpeg", SupportsShouldProcess = true)]
[OutputType(typeof(PcMediaResult))]
public sealed class InvokePcFfmpegCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipelineByPropertyName = true)]
    [Alias("Source", "PSPath", "FullName")]
    public string LiteralPath { get; set; } = "";

    /// <summary>The file to write; its extension chooses ffmpeg's container.</summary>
    [Parameter(Mandatory = true, Position = 1, ValueFromPipelineByPropertyName = true)]
    [Alias("Target")]
    public string Destination { get; set; } = "";

    /// <summary>Output options: between the input and the output file.</summary>
    [Parameter(ValueFromPipelineByPropertyName = true)]
    [AllowEmptyCollection]
    public string[] Arguments { get; set; } = [];

    /// <summary>Input options: before <c>-i</c> (a start with <c>-ss</c>, say).</summary>
    [Parameter(ValueFromPipelineByPropertyName = true)]
    [AllowEmptyCollection]
    public string[] InputArguments { get; set; } = [];

    /// <summary>The length of what is written, for the percent; without it progress shows the time done.</summary>
    [Parameter(ValueFromPipelineByPropertyName = true)]
    public TimeSpan? Duration { get; set; }

    /// <summary>Passed to the result as it is.</summary>
    [Parameter(ValueFromPipelineByPropertyName = true)]
    [AllowEmptyString]
    public string? Note { get; set; }

    /// <summary>
    /// Output options of a first pass (two-pass encoding, API 1.13): ffmpeg runs with them and the output <c>NUL</c>
    /// first (give <c>-f null</c>), then with -Arguments; progress counts both.
    /// </summary>
    [Parameter(ValueFromPipelineByPropertyName = true)]
    [AllowEmptyCollection]
    public string[] FirstPass { get; set; } = [];

    [Parameter(Mandatory = true)]
    public string FfmpegPath { get; set; } = "";

    /// <summary>The progress activity.</summary>
    [Parameter]
    public string Activity { get; set; } = "Converting";

    /// <summary>
    /// The result takes the source's place (the target is next to it, or the source itself) and the source goes to the
    /// Recycle Bin, once ffmpeg succeeded, the result probes with the expected duration (-Duration) and is smaller (else
    /// a Larger row, the source untouched). Refused where there is no Recycle Bin (API 1.12).
    /// </summary>
    [Parameter]
    public SwitchParameter ReplaceOriginal { get; set; }

    /// <summary>A result that is not smaller than its source is not written: a Larger row (API 1.13; -ReplaceOriginal implies it).</summary>
    [Parameter]
    public SwitchParameter SkipLarger { get; set; }

    /// <summary>With -ReplaceOriginal: replace even when the result is not smaller (turning, removing metadata; API 1.16).</summary>
    [Parameter]
    public SwitchParameter AllowLarger { get; set; }

    [Parameter]
    public SwitchParameter Force { get; set; }

    /// <summary>Shared with the caller (a job): carries -Force, "all" answers and the job's name.</summary>
    [Parameter(DontShow = true)]
    public OverwritePolicy? Policy { get; set; }

    private sealed record MediaJob(string Source, string Target, string[] Arguments, string[] InputArguments, TimeSpan? Duration, string Note, string[] FirstPass);

    private readonly List<MediaJob> _jobs = [];
    private readonly CancellationTokenSource _cts = new();

    protected override void ProcessRecord()
    {
        try
        {
            var src = Full(LiteralPath, "source");
            if (!File.Exists(src)) throw new FileNotFoundException(Directory.Exists(src) ? "Not a file: " + src : "Not found: " + src);
            var target = Full(Destination, "target");
            _jobs.Add(new MediaJob(src, target, Arguments ?? [], InputArguments ?? [], Duration is { Ticks: > 0 } d ? d : null, Note ?? "", FirstPass ?? []));
        }
        catch (Exception ex) when (ex is not PipelineStoppedException)
        {
            WriteError(new ErrorRecord(ex, "PcFfmpegPath", ErrorCategory.InvalidArgument, LiteralPath));
        }
    }

    private string Full(string path, string what)
    {
        var full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(path, out var provider, out _);
        if (provider.Name != "FileSystem") throw new ArgumentException($"The {what} must be a file on disk: {path}");
        return full;
    }

    protected override void StopProcessing() => _cts.Cancel();

    protected override void EndProcessing()
    {
        if (AllowLarger && SkipLarger)
            ThrowTerminatingError(new ErrorRecord(new ArgumentException("Give -SkipLarger or -AllowLarger, not both."), "PcFfmpegLarger", ErrorCategory.InvalidArgument, null));
        if (!File.Exists(FfmpegPath))
            ThrowTerminatingError(new ErrorRecord(new FileNotFoundException("ffmpeg not found: " + FfmpegPath), "PcFfmpegMissing", ErrorCategory.NotInstalled, FfmpegPath));
        var policy = Policy ?? new OverwritePolicy();
        if (Force) policy.Force = true;
        policy.Stopping = () => Stopping;
        var run = new List<MediaJob>();
        var targets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var sources = new HashSet<string>(_jobs.Select(j => j.Source), StringComparer.OrdinalIgnoreCase);
        foreach (var job in _jobs)
        {
            if (Stopping) return;
            try
            {
                var itself = string.Equals(job.Target, job.Source, StringComparison.OrdinalIgnoreCase);
                if (itself && !ReplaceOriginal)
                    throw new IOException($"Would replace the file itself: {job.Source} (choose another format, folder or name, or -ReplaceOriginal).");
                if (!targets.Add(job.Target)) throw new IOException($"Another file is already written to {job.Target}.");
                if (ReplaceOriginal)
                {
                    if (!string.Equals(System.IO.Path.GetDirectoryName(job.Target), System.IO.Path.GetDirectoryName(job.Source), StringComparison.OrdinalIgnoreCase))
                        throw new IOException($"-ReplaceOriginal writes next to the file: {job.Target} is in another folder.");
                    if (!itself && sources.Contains(job.Target)) throw new IOException($"Would write over {System.IO.Path.GetFileName(job.Target)}, which is replaced too: convert them one at a time.");
                    if (MediaReplace.NoRecycleBin(job.Source) is { } why) throw new IOException(why);
                }
                if (!ShouldProcess(job.Target, ReplaceOriginal ? $"Replace {job.Source} (the original to the Recycle Bin)" : $"Convert {job.Source}"))
                {
                    WriteObject(Result("WhatIf", job, null, null));
                    continue;
                }
                if (Directory.Exists(job.Target)) throw new IOException("A folder has that name: " + job.Target);
                if (!itself && File.Exists(job.Target))
                {
                    var choice = policy.Decide(job.Target, ItemFacts.Of(new FileInfo(job.Source)), ItemFacts.Of(new FileInfo(job.Target)));
                    if (choice == OverwriteChoice.Cancel)
                    {
                        WriteError(new ErrorRecord(new OverwriteCancelledException(), "PcFfmpegCancelled", ErrorCategory.OperationStopped, null));
                        return;
                    }
                    if (choice == OverwriteChoice.Skip)
                    {
                        WriteObject(Result("Skipped", job, null, null));
                        continue;
                    }
                }
                run.Add(job);
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex, "PcFfmpeg", ErrorCategory.WriteError, job.Source));
            }
        }
        var total = run.Sum(j => j.Duration?.TotalSeconds ?? 0);
        double before = 0;
        for (var i = 0; i < run.Count; i++)
        {
            if (Stopping) return;
            var job = run[i];
            try
            {
                var sourceLength = new FileInfo(job.Source).Length; // before -ReplaceOriginal replaces it
                var (length, elapsed, status, note) = Convert(job, i, run.Count, before, total);
                if (length is null) return; // stopped
                WriteObject(Result(status, job, length, elapsed, note, sourceLength));
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                var category = ex is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ErrorCategory.WriteError;
                WriteError(new ErrorRecord(ex, "PcFfmpeg", category, job.Source));
            }
            before += job.Duration?.TotalSeconds ?? 0;
        }
        if (run.Count > 0)
        {
            WriteProgress(new ProgressRecord(2, Activity, "Done") { ParentActivityId = run.Count > 1 ? 1 : -1, RecordType = ProgressRecordType.Completed });
            if (run.Count > 1) WriteProgress(new ProgressRecord(1, Activity, "Done") { RecordType = ProgressRecordType.Completed });
        }
    }

    private PcMediaResult Result(string status, MediaJob job, long? length, TimeSpan? elapsed, string? note = null, long? sourceLength = null) => new()
    {
        Status = status,
        Source = job.Source,
        Path = job.Target,
        SourceLength = sourceLength ?? new FileInfo(job.Source).Length,
        Length = length,
        Duration = job.Duration,
        Elapsed = elapsed,
        Note = note is null ? job.Note : string.IsNullOrEmpty(job.Note) ? note : job.Note + "; " + note,
        Command = CommandLine(FfmpegPath, ArgumentsFor(job, job.Target)),
    };

    /// <summary>ffmpeg's whole argument list, writing to <paramref name="output"/>.</summary>
    private static List<string> ArgumentsFor(MediaJob job, string output)
    {
        var args = new List<string> { "-hide_banner", "-nostdin", "-y" };
        args.AddRange(job.InputArguments);
        args.Add("-i");
        args.Add(job.Source);
        args.AddRange(job.Arguments);
        args.Add(output);
        return args;
    }

    /// <summary>A command line PowerShell runs as it is: arguments with spaces or quotes single-quoted.</summary>
    internal static string CommandLine(string exe, IEnumerable<string> args)
    {
        static string Q(string a) => a.Length > 0 && a.All(c => char.IsLetterOrDigit(c) || "-_.:/\\=+,".Contains(c)) ? a : Engine.Quote(a);
        return "& " + Engine.Quote(exe) + " " + string.Join(' ', args.Select(Q));
    }

    /// <summary>
    /// Runs one job; the size written, the time taken, the status (Converted, Replaced, Larger) and a note, or a null
    /// length when the command was stopped.
    /// </summary>
    private (long? Length, TimeSpan? Elapsed, string Status, string? Note) Convert(MediaJob job, int index, int count, double before, double total)
    {
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(job.Target)!);
        var part = MediaTemp.Name(job.Target, System.IO.Path.GetExtension(job.Target));
        var clock = Stopwatch.StartNew();
        var keep = false;
        var name = System.IO.Path.GetFileName(job.Source);
        try
        {
            // Two passes: the first to NUL, each counted as half of the file's progress.
            var passes = job.FirstPass.Length > 0 ? 2 : 1;
            if (passes == 2)
            {
                var first = new List<string>(job.InputArguments) { "-i", job.Source };
                first.InsertRange(0, ["-hide_banner", "-nostdin", "-y"]);
                first.AddRange(job.FirstPass);
                first.Add("NUL");
                if (Run(first, job, name, index, count, before, total, clock, 1, passes) is null) return (null, null, "", null);
            }
            var done = Run(ArgumentsFor(job, part), job, name, index, count, before, total, clock, passes, passes);
            if (done is null) return (null, null, "", null);
            if (!File.Exists(part) || new FileInfo(part).Length == 0) throw new IOException($"ffmpeg wrote nothing for {name}.");
            var source = new FileInfo(job.Source);
            if ((ReplaceOriginal || SkipLarger) && !AllowLarger)
            {
                var written = new FileInfo(part).Length;
                if (written >= source.Length)
                    return (written, clock.Elapsed, "Larger", $"not written: {GetPcFolderUsageCommand.FormatBytes(written)}, not smaller than the original");
            }
            if (ReplaceOriginal)
            {
                Verify(part, name, job.Duration, done.Value);
                if (Stopping || _cts.IsCancellationRequested) return (null, null, "", null);
                MediaReplace.Replace(part, job.Source, job.Target, () => keep = true);
                return (new FileInfo(job.Target).Length, clock.Elapsed, "Replaced", null);
            }
            File.SetCreationTimeUtc(part, source.CreationTimeUtc);
            File.SetLastWriteTimeUtc(part, source.LastWriteTimeUtc);
            File.Move(part, job.Target, overwrite: true);
            return (new FileInfo(job.Target).Length, clock.Elapsed, "Converted", null);
        }
        finally
        {
            if (!keep && File.Exists(part)) MediaTemp.Delete(part);
        }
    }

    /// <summary>
    /// Runs ffmpeg once (pass <paramref name="pass"/> of <paramref name="passes"/>) with progress; the time written, or
    /// null when the command was stopped. Throws when ffmpeg fails.
    /// </summary>
    private double? Run(List<string> args, MediaJob job, string name, int index, int count, double before, double total, Stopwatch clock, int pass, int passes)
    {
        // Progress as key=value lines on stdout, errors only on stderr.
        args.InsertRange(3, ["-v", "error", "-nostats", "-progress", "pipe:1", "-stats_period", "0.5"]);
        var info = new ProcessStartInfo(FfmpegPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };
        foreach (var a in args) info.ArgumentList.Add(a);
        var lines = new ConcurrentQueue<string>();
        var errors = new ConcurrentQueue<string>();
        using var p = new Process { StartInfo = info };
        p.OutputDataReceived += (_, e) => { if (e.Data is { } l) lines.Enqueue(l); };
        p.ErrorDataReceived += (_, e) =>
        {
            if (string.IsNullOrWhiteSpace(e.Data)) return;
            errors.Enqueue(e.Data.Trim());
            while (errors.Count > 20) errors.TryDequeue(out string? _);
        };
        if (!p.Start()) throw new InvalidOperationException("ffmpeg did not start: " + FfmpegPath);
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
        double done = 0, speed = 0;
        var shown = -1L;
        var seconds = job.Duration?.TotalSeconds ?? 0;
        // The whole file's progress: earlier passes done, this one by its share.
        double Overall() => seconds > 0 ? (seconds * (pass - 1) + Math.Min(done, seconds)) / passes : done;
        var label = passes > 1 ? $"pass {pass} of {passes}" : null;
        Report(job, name, index, count, before, total, Overall(), speed / passes, clock, label);
        while (!p.WaitForExit(100))
        {
            if (Stopping || _cts.IsCancellationRequested)
            {
                try { p.Kill(true); } catch (InvalidOperationException) { }
                p.WaitForExit(5000);
                return null;
            }
            var changed = false;
            while (lines.TryDequeue(out var line))
            {
                var eq = line.IndexOf('=');
                if (eq <= 0) continue;
                var key = line[..eq];
                var value = line[(eq + 1)..].Trim();
                if (key == "out_time_us" && long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var us) && us >= 0)
                {
                    done = us / 1e6;
                    changed = true;
                }
                else if (key == "speed" && double.TryParse(value.TrimEnd('x'), NumberStyles.Float, CultureInfo.InvariantCulture, out var s)) speed = s;
            }
            if (changed && clock.ElapsedMilliseconds - shown >= 250)
            {
                shown = clock.ElapsedMilliseconds;
                // The time left assumes the passes still to come run as fast as this one.
                Report(job, name, index, count, before, total, Overall(), speed / passes, clock, label);
            }
        }
        p.WaitForExit(); // the async readers are done after this
        if (Stopping || _cts.IsCancellationRequested) return null;
        if (p.ExitCode != 0)
        {
            var last = errors.ToArray();
            var which = passes > 1 ? $" (pass {pass} of {passes})" : "";
            throw new IOException($"ffmpeg failed ({p.ExitCode}) on {name}{which}: {(last.Length > 0 ? last[^1] : "no message")}");
        }
        return done;
    }

    /// <summary>
    /// -ReplaceOriginal: the result must probe (ffprobe next to ffmpeg) with the expected length; without ffprobe, the
    /// length ffmpeg reported writing counts. Throws, so the original is kept, when it does not.
    /// </summary>
    private void Verify(string part, string name, TimeSpan? expected, double reported)
    {
        var probe = System.IO.Path.Combine(System.IO.Path.GetDirectoryName(FfmpegPath)!, "ffprobe.exe");
        double actual = reported;
        if (File.Exists(probe))
        {
            var info = new ProcessStartInfo(probe) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var a in new[] { "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", part }) info.ArgumentList.Add(a);
            using var p = Process.Start(info) ?? throw new IOException("ffprobe did not start: " + probe);
            var err = p.StandardError.ReadToEndAsync();
            var output = p.StandardOutput.ReadToEnd().Trim();
            p.WaitForExit();
            if (p.ExitCode != 0)
                throw new IOException($"The result for {name} does not read back, so the original is kept: {err.Result.Trim()}");
            if (!double.TryParse(output, NumberStyles.Float, CultureInfo.InvariantCulture, out actual)) actual = reported;
        }
        if (expected is { } e && !MediaReplace.DurationMatches(e.TotalSeconds, actual))
            throw new IOException($"The result for {name} is {Clock(actual)} long, not {Clock(e.TotalSeconds)}, so the original is kept.");
    }

    /// <summary>The file's progress (and, with several, the whole run's): percent, speed and time left.</summary>
    private void Report(MediaJob job, string name, int index, int count, double before, double total, double done, double speed, Stopwatch clock, string? pass = null)
    {
        var seconds = job.Duration?.TotalSeconds ?? 0;
        var status = new StringBuilder(name);
        if (pass is not null) status.Append(" (").Append(pass).Append(')');
        var record = new ProgressRecord(2, Activity, name) { ParentActivityId = count > 1 ? 1 : -1 };
        if (seconds > 0)
        {
            var percent = (int)Math.Clamp(done * 100 / seconds, 0, 100);
            record.PercentComplete = percent;
            status.Append(": ").Append(percent).Append('%');
            if (speed > 0)
            {
                status.Append(", ").Append(speed.ToString("0.0#", CultureInfo.InvariantCulture)).Append("× speed");
                var left = Math.Max(0, (seconds - done) / speed);
                record.SecondsRemaining = (int)Math.Ceiling(left);
                status.Append(", ").Append(Clock(left)).Append(" left");
            }
        }
        else if (done > 0) status.Append(": ").Append(Clock(done)).Append(" written");
        record.StatusDescription = status.ToString();
        if (count > 1)
        {
            var whole = new ProgressRecord(1, Activity, $"{index + 1} of {count}");
            if (total > 0) whole.PercentComplete = (int)Math.Clamp((before + Math.Min(done, seconds > 0 ? seconds : done)) * 100 / total, 0, 100);
            WriteProgress(whole);
        }
        WriteProgress(record);
    }

    private static string Clock(double seconds)
    {
        var t = TimeSpan.FromSeconds(Math.Round(seconds));
        return t.TotalHours >= 1 ? t.ToString(@"h\:mm\:ss", CultureInfo.InvariantCulture) : t.ToString(@"m\:ss", CultureInfo.InvariantCulture);
    }
}
