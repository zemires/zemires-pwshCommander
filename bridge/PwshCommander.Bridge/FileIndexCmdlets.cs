// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Management.Automation;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// The index of Go to file (Ctrl+G) belongs to the app, not to this process. The event <c>{t:'indexAsk'}</c> asks the
/// app; it answers with the <c>index</c> op on the pipe reader thread, while the pipeline thread waits.
/// </summary>
internal static class FileIndex
{
    private static readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement?>> Pending = new();

    /// <summary>The app's answer: the open index as JSON, or null when none is open. Throws what went wrong there.</summary>
    internal static JsonElement? Ask(string op, string? path, Func<bool> stopping)
    {
        var ask = Guid.NewGuid().ToString("N");
        var tcs = new TaskCompletionSource<JsonElement?>(TaskCreationOptions.RunContinuationsAsynchronously);
        Pending[ask] = tcs;
        try
        {
            Engine.Send(new { t = "indexAsk", ask, op, path });
            // Test-PcPlugin recorded the question instead of asking: nothing would ever answer it.
            if (Engine.InTest) return null;
            while (!tcs.Task.IsCompleted)
            {
                if (stopping()) throw new PipelineStoppedException();
                Task.WaitAny([tcs.Task], 100);
            }
            return tcs.Task.GetAwaiter().GetResult();
        }
        finally { Pending.TryRemove(ask, out _); }
    }

    internal static object Answer(JsonElement m)
    {
        var ask = m.TryGetProperty("ask", out var a) ? a.GetString() ?? "" : "";
        // Stopped meanwhile (Ctrl+C): nobody waits for it any more.
        if (!Pending.TryGetValue(ask, out var tcs)) return new { };
        if (m.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String)
            tcs.TrySetException(new InvalidOperationException(e.GetString()));
        else
            tcs.TrySetResult(m.TryGetProperty("index", out var i) && i.ValueKind == JsonValueKind.Object ? i.Clone() : null);
        return new { };
    }

    /// <summary>The app went away.</summary>
    internal static void CancelAll()
    {
        foreach (var tcs in Pending.Values) tcs.TrySetException(new InvalidOperationException("The app is not connected."));
    }
}

/// <summary>What the index cmdlets share: asking the app, and the index as an object.</summary>
public abstract class FileIndexCommand : PSCmdlet
{
    protected override void BeginProcessing()
    {
        // Listing runspaces load the plugins too: each would ask the app.
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool")) || !(Engine.Connected || Engine.InTest))
            ThrowTerminatingError(new ErrorRecord(new InvalidOperationException(
                $"{MyInvocation.MyCommand.Name} works only in pwshCommander's terminal: not in listing runspaces or the administrator helper."),
                "PcFileIndexUnavailable", ErrorCategory.InvalidOperation, null));
    }

    /// <summary>False when it failed; the error is written.</summary>
    private protected bool Ask(string op, string? path, out JsonElement? index)
    {
        index = null;
        try
        {
            index = FileIndex.Ask(op, path, () => Stopping);
            return true;
        }
        catch (InvalidOperationException ex)
        {
            WriteError(new ErrorRecord(ex, "PcFileIndexFailed", ErrorCategory.InvalidOperation, path));
            return false;
        }
    }

    private static bool Ready(JsonElement i) => !i.GetProperty("busy").GetBoolean() && i.GetProperty("text").GetBoolean();

    /// <summary>-Wait: until names and text can be searched; -PassThru: the index as an object.</summary>
    private protected void Finish(JsonElement? index, bool wait, bool passThru)
    {
        var root = index?.GetProperty("root").GetString();
        while (wait && index is { } i && !Ready(i))
        {
            var progress = new ProgressRecord(0, "Indexing " + root, $"{i.GetProperty("files").GetInt64():N0} files");
            WriteProgress(progress);
            Thread.Sleep(200);
            if (Stopping) return;
            if (!Ask("get", null, out index)) return;
            // Closed, or another folder's by now.
            if (index?.GetProperty("root").GetString() != root)
            {
                WriteError(new ErrorRecord(new InvalidOperationException($"The index of {root} was closed."), "PcFileIndexClosed", ErrorCategory.OperationStopped, root));
                return;
            }
        }
        if (passThru && index is { } done) WriteObject(ToObject(done));
    }

    private protected static PSObject ToObject(JsonElement i)
    {
        var o = new PSObject();
        o.TypeNames.Insert(0, "PwshCommander.FileIndex");
        void Add(string name, object? value) => o.Properties.Add(new PSNoteProperty(name, value));
        var busy = i.GetProperty("busy").GetBoolean();
        Add("Root", i.GetProperty("root").GetString());
        Add("Kind", i.GetProperty("kind").GetString());
        Add("Files", i.GetProperty("files").GetInt64());
        Add("State", busy ? "Reading" : "Ready");
        // Never in a cloud folder: it would download the files.
        Add("TextSearch", i.GetProperty("kind").GetString() == "cloud" ? "None" : i.GetProperty("text").GetBoolean() ? "Ready" : "Reading");
        Add("LastUsed", DateTime.Now.AddSeconds(-i.GetProperty("unused").GetDouble()));
        return o;
    }
}

/// <summary>
/// The open index of Go to file: its folder, how many files, and whether it is ready. Nothing when none is open.
/// <code>Get-PcFileIndex</code>
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcFileIndex")]
public sealed class GetPcFileIndexCommand : FileIndexCommand
{
    protected override void EndProcessing()
    {
        if (Ask("get", null, out var i)) Finish(i, wait: false, passThru: true);
    }
}

/// <summary>
/// Opens the index of Go to file for a folder (in a git work tree, for the whole tree); by default the active panel's.
/// The app holds one index: another folder's is closed. It closes by itself after 10 minutes without use.
/// <code>Start-PcFileIndex D:\src\app -Wait</code>
/// </summary>
[Cmdlet(VerbsLifecycle.Start, "PcFileIndex")]
public sealed class StartPcFileIndexCommand : FileIndexCommand
{
    [Parameter(Position = 0, ValueFromPipelineByPropertyName = true)]
    [Alias("Path", "PSPath", "FullName")]
    [ValidateNotNullOrEmpty]
    public string? LiteralPath { get; set; }

    /// <summary>Return only when names and text can be searched.</summary>
    [Parameter]
    public SwitchParameter Wait { get; set; }

    /// <summary>Return the index, as Get-PcFileIndex does.</summary>
    [Parameter]
    public SwitchParameter PassThru { get; set; }

    protected override void ProcessRecord()
    {
        var path = LiteralPath;
        if (path is null && Selection.Panel(false) is { Provider: "FileSystem", Dir.Length: > 0 } panel) path = panel.Dir;
        path = SessionState.Path.GetUnresolvedProviderPathFromPSPath(path ?? ".", out var provider, out _);
        if (provider.Name != "FileSystem")
        {
            WriteError(new ErrorRecord(new ArgumentException($"Only folders on disk can be indexed: {path}"), "PcFileIndexPath", ErrorCategory.InvalidArgument, path));
            return;
        }
        if (Ask("start", Paths.Plain(path), out var i)) Finish(i, Wait, PassThru);
    }
}

/// <summary>
/// Reads the folder of the open index again (Ctrl+R in Go to file). Git work trees and folders on disk are followed
/// without it; a cloud folder is not.
/// </summary>
[Cmdlet(VerbsData.Update, "PcFileIndex")]
public sealed class UpdatePcFileIndexCommand : FileIndexCommand
{
    /// <summary>Return only when names and text can be searched.</summary>
    [Parameter]
    public SwitchParameter Wait { get; set; }

    /// <summary>Return the index, as Get-PcFileIndex does.</summary>
    [Parameter]
    public SwitchParameter PassThru { get; set; }

    protected override void EndProcessing()
    {
        if (Ask("update", null, out var i)) Finish(i, Wait, PassThru);
    }
}

/// <summary>
/// Closes the index of Go to file, if one is open. Until then Windows refuses to rename or move an indexed git work
/// tree, and the folders above any indexed folder.
/// <code>Stop-PcFileIndex; Rename-Item D:\src\app app2</code>
/// </summary>
[Cmdlet(VerbsLifecycle.Stop, "PcFileIndex")]
public sealed class StopPcFileIndexCommand : FileIndexCommand
{
    protected override void EndProcessing() => Ask("stop", null, out _);
}

/// <summary>Forgets which files were opened, which Go to file shows first and ranks higher.</summary>
[Cmdlet(VerbsCommon.Clear, "PcFileHistory")]
public sealed class ClearPcFileHistoryCommand : FileIndexCommand
{
    protected override void EndProcessing() => Ask("clear", null, out _);
}
