// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// Watches the session's PowerShell jobs (Start-PcJob, Start-ThreadJob, Start-Job, `&amp;`) and streams
/// their state and latest progress record to the app.
/// The job list comes from Get-Job, handed over by init.ps1 at every prompt (the pipeline thread is the
/// only one allowed to call cmdlets). Reading job state and progress from this timer thread is safe:
/// Job and PSDataCollection are thread-safe, and nothing here touches the main runspace.
/// </summary>
public static class Jobs
{
    /// <summary>Most recent jobs sent to the app; the dropdown shows this many.</summary>
    private const int Max = 10;

    private static readonly object Lock = new();
    private static List<Job> _jobs = [];
    private static Timer? _timer;
    private static string _lastSent = "[]";
    private static Action<object>? _send;

    internal static void Init(Action<object> send) => _send = send;

    /// <summary>Called from init.ps1 with @(Get-Job) at every prompt and after Clear.</summary>
    public static void Sync(object[]? jobs)
    {
        // Not the handlers of Register-EngineEvent/Register-ObjectEvent -Action (Oh My Posh has two): they are jobs to
        // PowerShell but never finish, so they would fill the list and keep the timer polling.
        var list = (jobs ?? []).Select(j => j is PSObject p ? p.BaseObject : j).OfType<Job>()
            .Where(j => j is not PSEventJob).ToList();
        lock (Lock)
        {
            _jobs = list;
            _timer ??= new Timer(_ => Tick(), null, Timeout.Infinite, Timeout.Infinite);
            _timer.Change(0, Timeout.Infinite);
        }
    }

    /// <summary>Stop a job without waiting for the prompt: StopJob is safe off the pipeline thread.</summary>
    internal static object Stop(int id)
    {
        Job? job;
        lock (Lock) job = _jobs.FirstOrDefault(j => j.Id == id);
        if (job is null) throw new InvalidOperationException($"No job with id {id}.");
        if (!IsFinished(job.JobStateInfo.State)) job.StopJob();
        Kick();
        return new { };
    }

    private static void Kick()
    {
        lock (Lock) _timer?.Change(0, Timeout.Infinite);
    }

    private static bool IsFinished(JobState s) =>
        s is JobState.Completed or JobState.Failed or JobState.Stopped or JobState.Disconnected;

    private static void Tick()
    {
        List<Job> jobs;
        lock (Lock) jobs = _jobs;
        var recent = jobs.OrderByDescending(j => j.Id).Take(Max).ToList();
        // Read each state once, before the snapshot: polling goes on while what was sent says "running". Checking
        // the live states afterwards lost a job that finished in between: "Running" was sent, polling stopped,
        // and "Completed" waited for the next prompt.
        var states = recent.Select(j => j.JobStateInfo.State).ToList();
        var snapshot = recent.Select(Snapshot).ToList();
        var json = JsonSerializer.Serialize(snapshot);
        if (json != _lastSent)
        {
            _lastSent = json;
            _send?.Invoke(new { t = "jobs", jobs = snapshot });
        }
        // Poll only while something is running; the next prompt or Stop kicks it again.
        if (states.Any(s => !IsFinished(s)))
            lock (Lock) _timer?.Change(300, Timeout.Infinite);
    }

    private static object Snapshot(Job job)
    {
        var state = job.JobStateInfo.State;
        var progress = LastProgress(job);
        int errors = 0;
        string? error = null;
        try
        {
            errors = CountErrors(job, ref error);
            if (state == JobState.Failed && job.JobStateInfo.Reason is { } reason) error ??= reason.Message;
        }
        catch { /* collection disposed by Remove-Job */ }

        return new
        {
            id = job.Id,
            name = job.Name,
            command = job.Command,
            state = state.ToString(),
            percent = progress?.PercentComplete ?? -1,
            status = progress is null ? null : Describe(progress),
            errors,
            error,
            started = Ms(job.PSBeginTime),
            ended = Ms(job.PSEndTime),
        };
    }

    private static ProgressRecord? LastProgress(Job job)
    {
        try
        {
            // ThreadJob reports on itself; Start-Job / remoting jobs report on their child jobs.
            if (job.Progress.Count > 0) return job.Progress[job.Progress.Count - 1];
            foreach (var c in job.ChildJobs)
                if (c.Progress.Count > 0) return c.Progress[c.Progress.Count - 1];
        }
        catch { }
        return null;
    }

    private static string Describe(ProgressRecord p)
    {
        if (p.RecordType == ProgressRecordType.Completed) return "";
        var text = string.IsNullOrEmpty(p.StatusDescription) || p.StatusDescription == "Processing" ? p.Activity : p.StatusDescription;
        return string.IsNullOrEmpty(p.CurrentOperation) ? text : $"{text} · {p.CurrentOperation}";
    }

    private static int CountErrors(Job job, ref string? first)
    {
        var n = 0;
        foreach (var j in job.ChildJobs.Prepend(job))
        {
            var errs = j.Error;
            if (errs.Count == 0) continue;
            if (j != job || job.ChildJobs.Count == 0) n += errs.Count;
            first ??= errs[0].Exception?.Message ?? errs[0].ToString();
        }
        return n;
    }

    private static long Ms(DateTime? t) =>
        t is { } v && v != default ? new DateTimeOffset(v.ToUniversalTime()).ToUnixTimeMilliseconds() : 0;
}
