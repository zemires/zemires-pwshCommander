// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>What happens to one item whose target already exists.</summary>
public enum OverwriteChoice { Overwrite, Skip, Cancel }

/// <summary>
/// How one copy, move or unpack treats targets that already exist: -Force overwrites them all; otherwise each
/// one is asked in the app (<see cref="Overwrite.Ask"/>), and "Overwrite all" / "Skip all" stick for the rest
/// of the operation. Start-PcJob creates one and hands it to the cmdlets its thread job runs (-Policy).
/// </summary>
public sealed class OverwritePolicy
{
    /// <summary>Overwrite without asking (-Force, or "Overwrite all").</summary>
    public bool Force { get; set; }

    /// <summary>Skip without asking ("Skip all").</summary>
    public bool SkipAll { get; set; }

    /// <summary>The job's name, shown in the question; null in the foreground.</summary>
    public string? Job { get; set; }

    /// <summary>Set by the cmdlet that uses the policy: a stopped command (Ctrl+C, Stop-Job) stops waiting.</summary>
    internal Func<bool> Stopping { get; set; } = () => false;

    public OverwritePolicy() { }

    public OverwritePolicy(bool force, string? job = null)
    {
        Force = force;
        Job = job;
    }

    /// <summary>Overwrites silently (temporary copies for the viewer and for opening entries).</summary>
    internal static OverwritePolicy Always => new(true);

    /// <summary>
    /// The choice for an existing target. Throws an IOException when nobody can be asked (pwsh outside the app),
    /// so the item fails with a message that names -Force.
    /// </summary>
    internal OverwriteChoice Decide(string target, ItemFacts source, ItemFacts existing)
    {
        if (Force) return OverwriteChoice.Overwrite;
        if (SkipAll) return OverwriteChoice.Skip;
        var answer = Overwrite.Ask(target, source, existing, Job, Stopping)
            ?? throw new IOException($"Already exists: {target} (use -Force to overwrite).");
        switch (answer)
        {
            case "overwrite": return OverwriteChoice.Overwrite;
            case "skip": return OverwriteChoice.Skip;
            case "overwriteAll":
                Force = true;
                return OverwriteChoice.Overwrite;
            case "skipAll":
                SkipAll = true;
                return OverwriteChoice.Skip;
            default: return OverwriteChoice.Cancel;
        }
    }
}

/// <summary>Size and time of a file or entry, shown side by side in the question.</summary>
internal readonly record struct ItemFacts(long? Size, DateTimeOffset? Time)
{
    public static ItemFacts Of(FileInfo f) => f.Exists ? new(f.Length, f.LastWriteTime) : new(null, null);
    public object ToJson() => new { size = Size, time = Time?.ToUnixTimeMilliseconds() };
}

/// <summary>Thrown when the user answers Cancel: the operation stops, and the command fails ($? false).</summary>
public sealed class OverwriteCancelledException() : OperationCanceledException("Cancelled: an existing item was not overwritten.");

/// <summary>
/// Asks the app whether to overwrite an existing item. The event <c>{t:'overwrite'}</c> opens a dialog; the app
/// answers with the <c>overwrite</c> op on the pipe reader thread, while the asking thread (the pipeline thread
/// of a foreground command, or a job's thread) waits. In the administrator helper the question goes over the
/// helper's pipe to the session's Invoke-PcAdmin, which asks the app the same way.
/// </summary>
public static class Overwrite
{
    private static readonly ConcurrentDictionary<string, TaskCompletionSource<string>> Pending = new();
    private static readonly HashSet<string> Answers = ["overwrite", "skip", "overwriteAll", "skipAll", "cancel"];

    /// <summary>
    /// The answer ("overwrite", "skip", "overwriteAll", "skipAll" or "cancel"), "cancel" when stopped meanwhile,
    /// or null when there is no app to ask.
    /// </summary>
    internal static string? Ask(string target, ItemFacts source, ItemFacts existing, string? job, Func<bool> stopping)
    {
        Func<object, bool>? send = Engine.Connected ? m => { Engine.Send(m); return true; } : AdminHost.SendAsk;
        if (send is null) return null;
        var ask = Guid.NewGuid().ToString("N");
        var tcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        Pending[ask] = tcs;
        try
        {
            if (!send(new { t = "overwrite", ask, target, src = source.ToJson(), dst = existing.ToJson(), job })) return null;
            // Test-PcPlugin recorded the question instead of asking: nothing would ever answer it.
            if (Engine.InTest) return "skip";
            while (!tcs.Task.Wait(100))
            {
                if (!stopping()) continue;
                // The app closes the dialog. (In the helper, a stop comes from the session, whose relay stops too.)
                if (Engine.Connected) Engine.Send(new { t = "overwriteDone", ask });
                return "cancel";
            }
            return tcs.Task.Result;
        }
        finally { Pending.TryRemove(ask, out _); }
    }

    /// <summary>The app's (or, in the helper, the session's) answer to question <paramref name="ask"/>.</summary>
    internal static object Answer(string ask, string answer)
    {
        if (!Answers.Contains(answer)) throw new ArgumentException("unknown answer: " + answer);
        if (!Pending.TryGetValue(ask, out var tcs)) throw new InvalidOperationException("No such question (already answered or cancelled).");
        tcs.TrySetResult(answer);
        return new { };
    }

    /// <summary>The app went away: every waiting operation stops.</summary>
    internal static void CancelAll()
    {
        foreach (var tcs in Pending.Values) tcs.TrySetResult("cancel");
    }

    /// <summary>
    /// Invoke-PcAdmin's side of a question from the helper: asks the app and returns the answer for the helper
    /// (the helper's policy keeps "all" answers). "cancel" when there is no app or the command is stopped.
    /// </summary>
    internal static string Relay(JsonElement m, Func<bool> stopping)
    {
        static ItemFacts Facts(JsonElement m, string name)
        {
            if (!m.TryGetProperty(name, out var f) || f.ValueKind != JsonValueKind.Object) return new(null, null);
            long? size = f.TryGetProperty("size", out var s) && s.ValueKind == JsonValueKind.Number ? s.GetInt64() : null;
            DateTimeOffset? time = f.TryGetProperty("time", out var t) && t.ValueKind == JsonValueKind.Number
                ? DateTimeOffset.FromUnixTimeMilliseconds(t.GetInt64()).ToLocalTime() : null;
            return new(size, time);
        }
        string S(string n) => m.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
        var job = S("job");
        return Ask(S("target"), Facts(m, "src"), Facts(m, "dst"), job.Length > 0 ? job : null, stopping) ?? "cancel";
    }
}
