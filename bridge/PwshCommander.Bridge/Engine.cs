using System.Collections.Concurrent;
using System.Management.Automation;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>A request that must run in the user's main runspace.</summary>
public sealed class MainRequest
{
    public required string Id { get; init; }
    /// <summary>"typed": run as if the user typed it (echoed, in history). "silent": run quietly, then redraw the prompt.</summary>
    public required string Kind { get; init; }
    public required string Script { get; init; }
    public bool IsCd { get; init; }
}

/// <summary>
/// Entry point used by init.ps1. Threading model:
/// - The pipe reader thread never touches the runspace. Main-lane requests are queued.
/// - When PSReadLine is waiting for input, we inject a wake chord into the console input
///   buffer; PSReadLine runs our key handler on the pipeline thread, which drains the queue.
/// - When a user command is running, requests wait until the next prompt.
/// </summary>
public static class Engine
{
    private static Pipe? _pipe;
    private static Lister? _lister;
    private static Icons? _icons;
    private static ShellMenu? _shellMenu;
    private static Media? _media;
    private static readonly ConcurrentQueue<MainRequest> Queue = new();
    private static readonly object QueueLock = new();
    private static volatile bool _inReadLine;
    private static volatile bool _wakePending;
    private static string? _pendingTypedId;
    private static string? _savedBuffer;
    private static int _savedCursor;
    private static string _lastLocation = "";

    public static bool Connected => _pipe is not null;

    public static void Connect(string pipeName, SessionState globalSessionState, string location, string psVersion)
    {
        if (_pipe is not null) return;
        _pipe = new Pipe(pipeName);
        _lister = new Lister();
        _icons = new Icons();
        Jobs.Init(o => _pipe?.Send(o));
        Progress.Init(o => _pipe?.Send(o));
        Selection.Register(globalSessionState.PSVariable);
        location = Paths.Plain(location);
        _lastLocation = location;
        _pipe.StartReading(OnMessage);
        _pipe.Send(new { t = "hello", pid = Environment.ProcessId, psVersion, location });
        ThreadPool.QueueUserWorkItem(_ => _lister.WarmUp());
    }

    // ---------------------------------------------------------------- pipe → engine

    private static void OnMessage(JsonElement m)
    {
        var t = m.GetProperty("t").GetString();
        switch (t)
        {
            case "sel":
                Selection.Update(m);
                break;
            case "req":
                HandleRequest(m);
                break;
        }
    }

    private static void HandleRequest(JsonElement m)
    {
        var id = m.GetProperty("id").GetString()!;
        var op = m.GetProperty("op").GetString();
        string Str(string n) => m.TryGetProperty(n, out var v) ? v.GetString() ?? "" : "";

        switch (op)
        {
            case "list":
                var format = m.TryGetProperty("format", out var fm) && fm.ValueKind == JsonValueKind.True;
                Background(id, () => _lister!.List(Str("path"), format));
                break;
            case "drives":
                Background(id, () => _lister!.Drives());
                break;
            case "read":
                var max = m.TryGetProperty("max", out var mx) ? mx.GetInt32() : 1 << 20;
                Background(id, () => _lister!.Read(Str("path"), max));
                break;
            case "dirSize":
                Background(id, () => _lister!.DirSize(Str("path")));
                break;
            case "icons":
                var items = m.GetProperty("items").Clone();
                _icons!.Get(items).ContinueWith(t =>
                {
                    if (t.IsFaulted) Reply(id, false, null, t.Exception!.InnerException!.Message);
                    else Reply(id, true, t.Result, null);
                });
                break;
            case "media":
                // A local file for the media viewer: extracted from a zip and/or decoded (HEIC, TIFF) on its own thread.
                (_media ??= new Media())
                    .Get(Str("path"), m.TryGetProperty("decode", out var dec) && dec.GetBoolean())
                    .ContinueWith(t =>
                    {
                        if (t.IsFaulted) Reply(id, false, null, t.Exception!.InnerException!.Message);
                        else Reply(id, true, t.Result, null);
                    });
                break;
            case "shellMenu":
                // The Windows (Explorer) context menu; its own STA thread, so it works while a command runs.
                var paths = m.GetProperty("paths").EnumerateArray().Select(p => p.GetString() ?? "").ToArray();
                var owner = long.TryParse(Str("owner"), out var h) ? new IntPtr(h) : IntPtr.Zero;
                (_shellMenu ??= new ShellMenu())
                    .Show(paths, m.GetProperty("x").GetInt32(), m.GetProperty("y").GetInt32(), owner,
                        m.TryGetProperty("extended", out var ex) && ex.GetBoolean(), Str("verb"))
                    .ContinueWith(t =>
                    {
                        if (t.IsFaulted) Reply(id, false, null, t.Exception!.InnerException!.Message);
                        else Reply(id, true, t.Result, null);
                    });
                break;
            case "jobStop":
                // Immediate, even while a foreground command runs: Job.StopJob needs no pipeline thread.
                var jobId = m.GetProperty("job").GetInt32();
                Background(id, () => Jobs.Stop(jobId));
                break;
            case "run":
                Enqueue(new MainRequest { Id = id, Kind = Str("kind") == "silent" ? "silent" : "typed", Script = Str("script") });
                break;
            case "cd":
                Enqueue(new MainRequest { Id = id, Kind = "silent", Script = "Set-Location -LiteralPath " + Quote(Str("path")), IsCd = true });
                break;
            default:
                Reply(id, false, null, "unknown op: " + op);
                break;
        }
    }

    private static void Background(string id, Func<object> work) =>
        ThreadPool.QueueUserWorkItem(_ =>
        {
            try { Reply(id, true, work(), null); }
            catch (Exception ex) { Reply(id, false, null, (ex.InnerException ?? ex).Message); }
        });

    private static void Enqueue(MainRequest r)
    {
        lock (QueueLock)
        {
            if (r.IsCd)
            {
                // Only the latest navigation matters: drop queued cd requests.
                var keep = Queue.Where(q => !q.IsCd).ToList();
                foreach (var q in Queue.Where(q => q.IsCd)) Reply(q.Id, true, new { superseded = true }, null);
                Queue.Clear();
                foreach (var q in keep) Queue.Enqueue(q);
            }
            Queue.Enqueue(r);
        }
        Wake();
    }

    private static void Wake()
    {
        if (!_inReadLine || _wakePending) return;
        _wakePending = true;
        if (!Native.InjectWakeKey()) _wakePending = false;
    }

    // ---------------------------------------------------------------- called from init.ps1 (pipeline thread)

    /// <param name="errors">$global:Error: errors newer than the marker taken when the command was typed tell
    /// whether it failed with "access denied", so the app can offer to retry it as administrator.</param>
    public static void EnterReadLine(bool lastRunStatus, string location, System.Collections.IList? errors = null)
    {
        if (_pendingTypedId is { } id)
        {
            _pendingTypedId = null;
            var denied = Denied(errors, _errorMarker);
            _errorMarker = null;
            Reply(id, true, new { success = lastRunStatus, denied }, null);
        }
        _inReadLine = true;
        Progress.Clear();
        location = Paths.Plain(location);
        _pipe?.Send(new { t = "prompt", location, success = lastRunStatus });
        if (!Queue.IsEmpty || _savedBuffer is not null) { _wakePending = false; Wake(); }
    }

    public static void ExitReadLine()
    {
        _inReadLine = false;
        _pipe?.Send(new { t = "busy" });
    }

    /// <summary>Called at the start of the wake key handler.</summary>
    public static void BeginWake() => _wakePending = false;

    public static MainRequest? Dequeue() => Queue.TryDequeue(out var r) ? r : null;

    /// <param name="newestError">$global:Error[0] before the command runs (null when empty).</param>
    public static void MarkTyped(string id, object? newestError = null)
    {
        _pendingTypedId = id;
        _errorMarker = newestError is PSObject p ? p.BaseObject : newestError;
    }

    private static object? _errorMarker;

    /// <summary>Whether any error newer than <paramref name="marker"/> ($Error is newest first) is "access denied".</summary>
    internal static bool Denied(System.Collections.IList? errors, object? marker)
    {
        if (errors is null) return false;
        foreach (var e in errors)
        {
            if (marker is not null && ReferenceEquals(e, marker)) break;
            if (IsDenied(e)) return true;
        }
        return false;
    }

    internal static bool IsDenied(object? e)
    {
        if (e is PSObject pso) e = pso.BaseObject;
        var rec = e as ErrorRecord ?? (e as IContainsErrorRecord)?.ErrorRecord;
        if (rec?.CategoryInfo.Category == ErrorCategory.PermissionDenied) return true;
        for (var x = rec?.Exception ?? e as Exception; x is not null; x = x.InnerException)
            if (x is UnauthorizedAccessException) return true;
        return false;
    }

    /// <summary>An event to the app (for components that live outside Engine).</summary>
    internal static void Send(object message) => _pipe?.Send(message);

    public static void SaveBuffer(string text, int cursor)
    {
        if (_savedBuffer is not null || string.IsNullOrEmpty(text)) return;
        _savedBuffer = text;
        _savedCursor = cursor;
    }

    public static bool HasSavedBuffer => _savedBuffer is not null;
    public static int SavedCursor => _savedCursor;

    public static string? TakeSavedBuffer()
    {
        var s = _savedBuffer;
        _savedBuffer = null;
        return s;
    }

    public static void OnLocation(string path, string provider)
    {
        if (provider == "FileSystem") path = Paths.Plain(path);
        if (string.Equals(path, _lastLocation, StringComparison.OrdinalIgnoreCase)) return;
        _lastLocation = path;
        _pipe?.Send(new { t = "loc", path, provider });
    }

    /// <summary>Key mappings, commands and context menu collected from keys.ps1 (see init.ps1), as JSON.</summary>
    public static void SendKeys(string json)
    {
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        _pipe?.Send(new { t = "keys", def = doc.RootElement.Clone() });
    }

    public static void Reply(string id, bool ok, object? data, string? error) =>
        _pipe?.Send(new { t = "res", id, ok, data, error });

    /// <summary>PowerShell single-quoted literal. PowerShell also treats typographic single quotes as quotes.</summary>
    public static string Quote(string s)
    {
        var sb = new System.Text.StringBuilder(s.Length + 2).Append('\'');
        foreach (var c in s)
        {
            sb.Append(c);
            if (c is '\'' or '‘' or '’' or '‚' or '‛') sb.Append(c);
        }
        return sb.Append('\'').ToString();
    }
}
