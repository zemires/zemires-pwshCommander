// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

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
    /// <summary>The folder to run in; "" stays where the session is.</summary>
    public string Dir { get; init; } = "";
    /// <summary>The selection the action was started with; null: the live one.</summary>
    internal Selection.Pair? Sel { get; init; }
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
    private static JsonLines? _pipe;
    private static Lister? _lister;
    private static Icons? _icons;
    private static ShellMenu? _shellMenu;
    private static readonly object ShellLock = new();
    /// <summary>The shell menu thread (the shellMenu op, Show-PcProperties), started on first use.</summary>
    internal static ShellMenu Shell
    {
        get { lock (ShellLock) return _shellMenu ??= new ShellMenu(); }
    }
    private static Media? _media;
    private static readonly Lazy<Thumbs> _thumbs = new(() => new Thumbs());
    private static readonly ConcurrentQueue<MainRequest> Queue = new();
    private static readonly object QueueLock = new();
    private static volatile bool _inReadLine;
    private static volatile bool _wakePending;
    private static string? _pendingTypedId;
    private static string? _savedBuffer;
    private static int _savedCursor;
    private static string _lastLocation = "";

    public static bool Connected => _pipe is not null;

    /// <summary>
    /// The culture's short date and time patterns for the app's Date column: Windows' regional format, with the
    /// user's own changes (CurrentCulture uses the user overrides), as Get-Culture shows them.
    /// </summary>
    private static object DateFormat()
    {
        var f = System.Globalization.CultureInfo.CurrentCulture.DateTimeFormat;
        return new
        {
            date = f.ShortDatePattern,
            time = f.ShortTimePattern,
            dateSep = f.DateSeparator,
            timeSep = f.TimeSeparator,
            am = f.AMDesignator,
            pm = f.PMDesignator,
            months = f.AbbreviatedMonthNames.Take(12).ToArray(),
            monthNames = f.MonthNames.Take(12).ToArray(),
            days = f.AbbreviatedDayNames,
            dayNames = f.DayNames,
        };
    }

    /// <summary>The runspace init.ps1 connected in: the user's session.</summary>
    private static Guid? _mainRunspace;

    /// <summary>
    /// Whether this thread's runspace is the user's session: not a listing runspace, Test-PcPlugin's, the
    /// administrator helper or a pwsh outside the app.
    /// </summary>
    internal static bool InMainRunspace =>
        _mainRunspace is { } id && System.Management.Automation.Runspaces.Runspace.DefaultRunspace?.InstanceId == id;

    public static void Connect(string pipeName, SessionState globalSessionState, string location, string psVersion)
    {
        if (_pipe is not null) return;
        _mainRunspace = System.Management.Automation.Runspaces.Runspace.DefaultRunspace?.InstanceId;
        var pipe = JsonLines.Connect(pipeName, 5000);
        location = Paths.Plain(location);
        _lastLocation = location;
        // The app drops a connection whose first message is not this hello. Other threads send as soon as _pipe is
        // set (the Network drive's scan, started by Import-Module, sends 'network'), so the hello goes out first.
        pipe.TrySend(new { t = "hello", pid = Environment.ProcessId, psVersion, location, dateFormat = DateFormat() });
        _pipe = pipe;
        _lister = new Lister();
        // Copies that Edit-PcItem of ended sessions left.
        ThreadPool.QueueUserWorkItem(_ => RemoteEdit.Sweep());
        _icons = new Icons();
        Jobs.Init(o => _pipe?.TrySend(o));
        Progress.Init(o => _pipe?.TrySend(o));
        Selection.Register(globalSessionState.PSVariable);
        // When the app goes away, operations waiting for an overwrite answer stop. Requests the app sends after the
        // hello wait in the pipe until here, where the lister they need exists.
        pipe.StartReading("pwshCommander pipe reader", OnMessage, OnBadMessage, () =>
            {
                Overwrite.CancelAll();
                FileIndex.CancelAll();
            });
        ThreadPool.QueueUserWorkItem(_ => _lister.WarmUp());
        // After an app update: files only, no runspace. Whatever fails is tried again at the next start.
        ThreadPool.QueueUserWorkItem(_ =>
        {
            // An exception that got out of a pool thread would end the user's shell.
            try
            {
                AgentSkill.Refresh(
                    ex => SendLog("skill", "refreshing the agent skill: ", ex, "warn"),
                    folder => _pipe?.TrySend(new { t = "skill", outdated = new[] { folder } }) == true);
            }
            catch (Exception) { }
        });
    }

    /// <summary>Closes the pipe to the app; pwsh goes on without it (the app's pending requests fail). For tests.</summary>
    public static void Disconnect() => _pipe?.Dispose();

    // ---------------------------------------------------------------- pipe → engine

    private static void OnMessage(JsonElement m)
    {
        switch (Str(m, "t"))
        {
            case "sel":
                Selection.Update(m);
                break;
            case "req":
                HandleRequest(m);
                break;
        }
    }

    private static void OnBadMessage(Exception ex) => SendLog("message", "bad message: ", ex);

    /// <summary>
    /// Reports an error outside a request. The app's log takes only the area (a fixed name), the exception's type and
    /// its code (src-tauri/src/applog.rs): the message may hold paths or commands, and shows in the page's console only.
    /// </summary>
    internal static void SendLog(string area, string text, Exception ex, string level = "error")
    {
        ex = Unwrap(ex);
        _pipe?.TrySend(new { t = "log", level, message = text + ex.Message, area, errorType = ex.GetType().Name, errorCode = ex.HResult });
    }

    /// <summary>
    /// Requests answered off the pipeline thread: each returns the reply's data, or throws. A handler may throw
    /// synchronously (a missing or ill-typed field) or fail its task; either way <see cref="Respond"/> replies.
    /// </summary>
    private static readonly Dictionary<string, Func<JsonElement, Task<object?>>> Handlers = new()
    {
        ["list"] = m =>
        {
            var path = Str(m, "path");
            var format = Bool(m, "format");
            return Background(() => _lister!.List(path, format));
        },
        ["drives"] = _ => Background(() => _lister!.Drives()),
        ["read"] = m =>
        {
            var path = Str(m, "path");
            var max = m.TryGetProperty("max", out var mx) ? mx.GetInt32() : 1 << 20;
            return Background(() => _lister!.Read(path, max));
        },
        // The viewer's hex mode (#164): bytes at an offset, base64.
        ["readRange"] = m =>
        {
            var path = Str(m, "path");
            var offset = Required(m, "offset").GetInt64();
            var length = Required(m, "length").GetInt32();
            return Background(() => _lister!.ReadRange(path, offset, length));
        },
        // The hex mode's find (#165): byte patterns (base64; text as Windows-1252 and UTF-16LE), the next match at or
        // after `from`, or with `back` the last one before it; stopped after ByteFind.Budget.
        ["findBytes"] = m =>
        {
            var path = Str(m, "path");
            var pats = Required(m, "patterns");
            if (pats.ValueKind != JsonValueKind.Array) throw new ArgumentException("patterns must be an array");
            var patterns = pats.EnumerateArray().Select(p => Convert.FromBase64String(p.GetString() ?? "")).ToArray();
            var from = Required(m, "from").GetInt64();
            var back = m.TryGetProperty("back", out var b) && b.ValueKind == JsonValueKind.True;
            var ignoreCase = m.TryGetProperty("ignoreCase", out var ic) && ic.ValueKind == JsonValueKind.True;
            // budgetMs (tests): a shorter budget only.
            var budget = m.TryGetProperty("budgetMs", out var bm) && bm.ValueKind == JsonValueKind.Number
                ? TimeSpan.FromMilliseconds(Math.Clamp(bm.GetDouble(), 0, ByteFind.Budget.TotalMilliseconds))
                : ByteFind.Budget;
            return Background(() => _lister!.FindBytes(path, patterns, ignoreCase, from, back, budget));
        },
        ["dirSize"] = m =>
        {
            var path = Str(m, "path");
            return Background(() => _lister!.DirSize(path));
        },
        // The panel's disk usage view (#33): one walk per tree, its folders asked for level by level.
        ["usage"] = m =>
        {
            var action = Str(m, "action");
            if (action == "start")
            {
                var path = Str(m, "path");
                return Background(() => UsageWalks.Start(path));
            }
            var walk = Required(m, "walk").GetInt32();
            return action switch
            {
                "level" => Background(() => UsageWalks.Level(walk, Str(m, "path"), Bool(m, "files"))),
                "sync" => Background(() => UsageWalks.Sync(walk, Str(m, "path"),
                    Required(m, "names").EnumerateArray().Select(n => n.GetString() ?? "").ToArray())),
                "refresh" => Background(() => UsageWalks.Refresh(walk, Str(m, "path"))),
                "stop" => Background(() => UsageWalks.Stop(walk)),
                "close" => Background(() => UsageWalks.Close(walk)),
                _ => throw new ArgumentException("usage: unknown action " + action),
            };
        },
        // Enter on a .lnk (#134): where the shortcut points, so a folder target opens in the panel.
        ["shortcut"] = m =>
        {
            var path = Str(m, "path");
            return Background(() =>
            {
                var i = Shortcut.Read(path);
                return new { target = i.Target, kind = i.Kind };
            });
        },
        ["icons"] = m => Boxed(_icons!.Get(Required(m, "items").Clone())),
        // A local file for the media viewer: downloaded from a content store (in the background lane), extracted
        // from a zip and/or decoded (HEIC, TIFF) on its own thread.
        ["media"] = m =>
        {
            var path = Str(m, "path");
            var decode = Bool(m, "decode");
            // Camera raws (#166): "preview", their embedded JPEG.
            var raw = m.TryGetProperty("raw", out var r) && r.ValueKind == JsonValueKind.String ? r.GetString() : null;
            return Background(() => _lister!.StoreLocal(path) ?? path)
                .ContinueWith(t => Boxed((_media ??= new Media()).Get((string)t.Result!, decode, raw)), TaskScheduler.Default)
                .Unwrap();
        },
        // A photo's EXIF for the viewer's info panel (#167): a store's file downloaded first, a zip entry extracted.
        ["imageInfo"] = m =>
        {
            var path = Str(m, "path");
            return Background(() => _lister!.StoreLocal(path) ?? path)
                .ContinueWith(t => Boxed((_media ??= new Media()).Info((string)t.Result!)), TaskScheduler.Default)
                .Unwrap();
        },
        // The explain viewer's facts (#174, Describe.cs): what a file, folder or item is, and the excerpt for a model.
        ["describe"] = m =>
        {
            var path = Str(m, "path");
            var max = m.TryGetProperty("maxBytes", out var mx) && mx.ValueKind == JsonValueKind.Number ? mx.GetInt32() : 65536;
            var provider = m.TryGetProperty("provider", out var pv) && pv.ValueKind == JsonValueKind.String ? pv.GetString() ?? "" : "";
            var vision = m.TryGetProperty("vision", out var vs) && vs.ValueKind == JsonValueKind.True;
            return Background(() => Describe.Run(_lister!, () => _media ??= new Media(), path, max, provider, vision));
        },
        // Thumbnails for the gallery view (#163): PNG files from the shell's thumbnail cache, on threads of their own.
        ["thumbs"] = m =>
        {
            var items = Required(m, "items").Clone();
            var size = Required(m, "size").GetInt32();
            if (items.GetArrayLength() > 64) throw new ArgumentException("At most 64 thumbnails per request");
            return Boxed(_thumbs.Value.Get(items, size));
        },
        // The Windows (Explorer) context menu; its own STA thread, so it works while a command runs.
        ["shellMenu"] = m =>
        {
            var paths = Required(m, "paths").EnumerateArray().Select(p => p.GetString() ?? "").ToArray();
            var owner = long.TryParse(Str(m, "owner"), out var h) ? new IntPtr(h) : IntPtr.Zero;
            var x = Required(m, "x").GetInt32();
            var y = Required(m, "y").GetInt32();
            return Boxed(Shell.Show(paths, x, y, owner, Bool(m, "extended"), Str(m, "verb")));
        },
        // Files on the Windows clipboard (Ctrl+V in a panel), or clear: empties it after a cut is pasted.
        ["clipboard"] = m => Bool(m, "clear") ? FileClipboard.Clear() : FileClipboard.Get(),
        // Virtual files dropped on the app (Drops.cs): the app marshals the source's data object into this process,
        // which shows it as Drop:\<drop>; sent by the app itself, never by the page.
        ["dropShare"] = m =>
        {
            var drop = Required(m, "drop").GetInt64();
            var objref = Str(m, "objref");
            return Background(() => DropStore.Share(drop, objref));
        },
        ["dropRelease"] = m =>
        {
            var drop = Required(m, "drop").GetInt64();
            return Background(() => DropStore.Release(drop));
        },
        // Immediate, even while a foreground command runs: Job.StopJob needs no pipeline thread.
        ["jobStop"] = m =>
        {
            var job = Required(m, "job").GetInt32();
            return Background(() => Jobs.Stop(job));
        },
        // The answer to an overwrite question (Overwrite.Ask), from the dialog; the asking thread is waiting.
        ["overwrite"] = m => Task.FromResult<object?>(Overwrite.Answer(Str(m, "ask"), Str(m, "answer"))),
        // The app's answer to an index cmdlet (FileIndex.Ask).
        ["index"] = m => Task.FromResult<object?>(FileIndex.Answer(m)),
        // The agent's lookups (AgentOps), in the background lane.
        ["find"] = m =>
        {
            var args = m.Clone();
            return Background(() => AgentOps.Find(_lister!, args));
        },
        ["help"] = m =>
        {
            var name = Str(m, "name");
            return Background(() => AgentOps.Help(name));
        },
        ["agentCaps"] = _ => Background(() => AgentOps.Caps()),
        ["checkScript"] = m =>
        {
            var script = Str(m, "script");
            return Background(() => AgentOps.CheckScript(script));
        },
        // Show-PcDialog: the preview in the background lane, and Cancel. OK is a main-lane request (HandleRequest).
        ["dialogPreview"] = m =>
        {
            var args = m.Clone();
            return Background(() => Dialogs.Preview(_lister!, args));
        },
        ["dialogClose"] = m => Task.FromResult<object?>(Dialogs.Close(Str(m, "dialog"))),
        // The hotlist (Ctrl+D): its common folders, and the entries of plugins' Add-PcHotlistItem -Items in the pool.
        ["hotlistFolders"] = m =>
        {
            var scripts = Str(m, "scriptsPath");
            return Background(() => Hotlist.Folders(scripts).Select(f => new { group = f.Group, name = f.Name, path = f.Path, icon = f.Icon }).ToList());
        },
        // The item menu on folders: the tags they have themselves (a repository's root in a folder that is in none).
        ["folderTags"] = m =>
        {
            string[] List(string name) => Required(m, name).EnumerateArray().Select(x => x.GetString() ?? "").Where(x => x.Length > 0).ToArray();
            var (paths, tags) = (List("paths"), List("tags"));
            return Background(() => new { tags = _lister!.CommonTags(paths, tags) });
        },
        // Settings' font pickers.
        ["fonts"] = _ => Background(() => Fonts.Families()),
        ["hotlistItems"] = m =>
        {
            var args = m.Clone();
            return Background(() => Hotlist.Items(_lister!, args));
        },
    };

    /// <summary>Requests for the main runspace: queued for the pipeline thread, which replies (init.ps1, EnterReadLine).</summary>
    private static readonly Dictionary<string, Func<string, JsonElement, MainRequest>> MainLane = new()
    {
        ["run"] = (id, m) => new MainRequest { Id = id, Kind = Str(m, "kind") == "silent" ? "silent" : "typed", Script = Str(m, "script"), Dir = Dir(m), Sel = Sel(m) },
        ["cd"] = (id, m) => new MainRequest { Id = id, Kind = "silent", Script = "Set-Location -LiteralPath " + Quote(Paths.ForCd(Str(m, "path"))), IsCd = true },
    };

    private static string Dir(JsonElement m) => Str(m, "dir") is { Length: > 0 } dir ? Paths.ForCd(dir) : "";

    private static Selection.Pair? Sel(JsonElement m) =>
        m.TryGetProperty("sel", out var sel) && sel.ValueKind == JsonValueKind.Object ? Selection.Pair.From(sel) : null;

    private static void HandleRequest(JsonElement m)
    {
        // Without an id there is nobody to answer: report it like any other bad message.
        if (!m.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.String || idEl.GetString() is not { Length: > 0 } id)
            throw new ArgumentException("request without an id");

        string op;
        try { op = Str(m, "op"); }
        catch (Exception ex)
        {
            Reply(id, ex);
            return;
        }

        // OK of a Show-PcDialog: its -Command builds the text in the background lane; the text is then typed like a
        // `run` request with this id, so the reply comes with the next prompt.
        if (op == "dialogOk")
        {
            var args = m.Clone();
            string dir;
            Selection.Pair? sel;
            try { (dir, sel) = (Dir(m), Sel(m)); }
            catch (Exception ex)
            {
                Reply(id, ex);
                return;
            }
            Task.Run(() =>
            {
                string text;
                try { text = Dialogs.Command(_lister!, args); }
                catch (Exception ex)
                {
                    Reply(id, ex.InnerException ?? ex);
                    return;
                }
                Enqueue(new MainRequest { Id = id, Kind = "typed", Script = text, Dir = dir, Sel = sel });
            });
            return;
        }

        if (MainLane.TryGetValue(op, out var make))
        {
            MainRequest r;
            try { r = make(id, m); }
            catch (Exception ex)
            {
                Reply(id, ex);
                return;
            }
            Enqueue(r);
            return;
        }

        Respond(id, Handlers.TryGetValue(op, out var handler)
            ? () => handler(m)
            : () => throw new ArgumentException("unknown op: " + op));
    }

    /// <summary>Replies to request <paramref name="id"/> once <paramref name="work"/> is done, whether it throws right away or its task fails.</summary>
    private static void Respond(string id, Func<Task<object?>> work)
    {
        Task<object?> task;
        try { task = work(); }
        catch (Exception ex) { task = Task.FromException<object?>(ex); }
        task.ContinueWith(t =>
        {
            if (t.IsCompletedSuccessfully) Reply(id, true, t.Result, null);
            else if (t.IsCanceled) Reply(id, new OperationCanceledException("cancelled"));
            else Reply(id, t.Exception!);
        }, TaskScheduler.Default);
    }

    /// <summary>Work for the thread pool. Its exception's inner exception, if any, is the message (as PowerShell wraps them).</summary>
    private static Task<object?> Background(Func<object> work) =>
        Task.Run<object?>(() =>
        {
            try { return work(); }
            catch (Exception ex) when (ex.InnerException is not null)
            {
                System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(ex.InnerException).Throw();
                throw;
            }
        });

    private static async Task<object?> Boxed<T>(Task<T> task) => await task.ConfigureAwait(false);

    private static Exception Unwrap(Exception ex)
    {
        while (ex is AggregateException { InnerException: { } inner }) ex = inner;
        return ex;
    }

    /// <summary>An optional string field ("" when missing or null); throws when it is not a string.</summary>
    private static string Str(JsonElement m, string name) =>
        !m.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null ? ""
        : v.ValueKind == JsonValueKind.String ? v.GetString()!
        : throw new ArgumentException($"field '{name}' must be a string");

    /// <summary>An optional boolean field (false when missing or null); throws when it is not a boolean.</summary>
    private static bool Bool(JsonElement m, string name) =>
        m.TryGetProperty(name, out var v) && v.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False or JsonValueKind.Null => false,
            _ => throw new ArgumentException($"field '{name}' must be a boolean"),
        };

    private static JsonElement Required(JsonElement m, string name) =>
        m.TryGetProperty(name, out var v) && v.ValueKind != JsonValueKind.Null ? v
        : throw new ArgumentException($"missing field '{name}'");

    private static void Enqueue(MainRequest r)
    {
        lock (QueueLock)
        {
            if (r.IsCd)
            {
                // Only the latest navigation matters: drop the cd requests at the end of the queue. One with a command
                // behind it stays: that command runs in its folder.
                var all = Queue.ToList();
                var keep = all.FindLastIndex(q => !q.IsCd) + 1;
                foreach (var q in all.Skip(keep)) Reply(q.Id, true, new { superseded = true }, null);
                Queue.Clear();
                foreach (var q in all.Take(keep)) Queue.Enqueue(q);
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
    /// <param name="history">Get-History -Count 1: a new id means a command ran (an empty line adds none).</param>
    /// <param name="exitCode">$LASTEXITCODE, for a failed native program.</param>
    public static void EnterReadLine(bool lastRunStatus, string location, System.Collections.IList? errors = null,
        object? history = null, object? lastExitCode = null)
    {
        var h = (history is PSObject hp ? hp.BaseObject : history) as Microsoft.PowerShell.Commands.HistoryInfo;
        var historyId = h?.Id ?? 0;
        // The first prompt (after the profile) reports nothing.
        var ran = _historyId is { } previous && historyId != previous;
        _historyId = historyId;
        // $LASTEXITCODE is whatever the user put there: only an integer counts.
        var exitCode = LanguagePrimitives.TryConvertTo<int>(lastExitCode is PSObject ep ? ep.BaseObject : lastExitCode, out var code) ? code : 0;
        var lastError = AgentOps.LastError(lastRunStatus, ran, errors, _runMarker, h?.CommandLine, exitCode);
        _runMarker = null;
        Selection.Unpin();
        if (_pendingTypedId is { } id)
        {
            _pendingTypedId = null;
            var denied = Denied(errors, _errorMarker);
            _errorMarker = null;
            // With "access denied", the typed line too: a dialog's OK did not get it from the app, and its
            // retry as administrator needs it.
            Reply(id, true, new { success = lastRunStatus, denied, command = denied ? h?.CommandLine : null }, null);
        }
        // A wake key from before is gone or harmless: the command that ran may have read it (ReadKey), and waiting for
        // it would leave every later request in the queue.
        _wakePending = false;
        _inReadLine = true;
        Progress.Clear();
        location = Paths.Plain(location);
        _pipe?.TrySend(new { t = "prompt", location, success = lastRunStatus, lastError });
        if (!Queue.IsEmpty || _savedBuffer is not null) { _wakePending = false; Wake(); }
    }

    /// <param name="newestError">$global:Error[0] as the accepted line starts (errors after it are its own).</param>
    /// <param name="line">The accepted line: the app names the running command by it.</param>
    public static void ExitReadLine(object? newestError = null, string? line = null)
    {
        _inReadLine = false;
        _runMarker = newestError is PSObject p ? p.BaseObject : newestError;
        var command = (line ?? "").Split('\n').Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0) ?? "";
        _pipe?.TrySend(new { t = "busy", command = command.Length > 200 ? command[..200] : command });
    }

    /// <summary>Called at the start of the wake key handler.</summary>
    public static void BeginWake() => _wakePending = false;

    /// <summary>The selection variables read the request's selection from now on, until the next prompt or EndSelection.</summary>
    public static void BeginSelection(MainRequest r) => Selection.Pin(r.Sel);

    public static void EndSelection() => Selection.Unpin();

    /// <summary>
    /// Around the Set-Location to a request's folder: it is no navigation, so the app gets no 'loc' for it (its panel
    /// would go there).
    /// </summary>
    public static void Entering(bool on) => _entering = on;

    private static bool _entering;

    public static MainRequest? Dequeue() => Queue.TryDequeue(out var r) ? r : null;

    /// <param name="newestError">$global:Error[0] before the command runs (null when empty).</param>
    public static void MarkTyped(string id, object? newestError = null)
    {
        _pendingTypedId = id;
        _errorMarker = newestError is PSObject p ? p.BaseObject : newestError;
    }

    private static object? _errorMarker;
    private static object? _runMarker;
    private static long? _historyId;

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
        // Win32 "access denied" (5) too: Stop-Process, a process's PriorityClass and other .NET wrappers of the
        // Win32 API report it as a Win32Exception inside their own exception.
        for (var x = rec?.Exception ?? e as Exception; x is not null; x = x.InnerException)
            if (x is UnauthorizedAccessException or System.ComponentModel.Win32Exception { NativeErrorCode: 5 }) return true;
        return false;
    }

    /// <summary>An event to the app (for components that live outside Engine).</summary>
    internal static void Send(object message)
    {
        // Test-PcPlugin's runspace: note the event instead of sending it (a plugin loading must not act on the app).
        if (!Testing.IsEmpty && System.Management.Automation.Runspaces.Runspace.DefaultRunspace is { } rs && Testing.TryGetValue(rs.InstanceId, out var sent))
        {
            var t = message is IDictionary<string, object?> d ? d["t"] : message.GetType().GetProperty("t")?.GetValue(message);
            lock (sent) sent.Add(t?.ToString() ?? "?");
            return;
        }
        _pipe?.TrySend(message);
    }

    /// <summary>True on the pipeline thread of a Test-PcPlugin runspace: events are recorded, nobody answers them.</summary>
    internal static bool InTest =>
        !Testing.IsEmpty && System.Management.Automation.Runspaces.Runspace.DefaultRunspace is { } rs && Testing.ContainsKey(rs.InstanceId);

    /// <summary>Runspaces of Test-PcPlugin: the events their plugin tried to send.</summary>
    internal static readonly System.Collections.Concurrent.ConcurrentDictionary<Guid, List<string>> Testing = new();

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
        path = Paths.Plain(path);
        if (string.Equals(path, _lastLocation, StringComparison.OrdinalIgnoreCase)) return;
        _lastLocation = path;
        if (_entering) return;
        _pipe?.TrySend(new { t = "loc", path, provider });
    }

    /// <summary>Key mappings, commands and context menu collected from keys.ps1 (see init.ps1), as JSON.</summary>
    public static void SendKeys(string json)
    {
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        _pipe?.TrySend(new { t = "keys", def = doc.RootElement.Clone() });
    }

    /// <summary>
    /// The plugins changed: the listing pool is replaced by one whose runspaces load them. Off the pipeline thread,
    /// so opening the new pool does not hold up the prompt.
    /// </summary>
    /// <summary>The plugins are published and unchanged: the listing pool may open (off the pipeline thread).</summary>
    internal static void ListerReady() => ThreadPool.QueueUserWorkItem(_ =>
    {
        try { _lister?.Ready(); }
        catch (Exception ex) { SendLog("listing-pool", "Opening the listing pool failed: ", ex); }
    });

    internal static void ReloadLister()
    {
        // Listings from now on wait for the new pool, so none runs with the old plugins (their functions, which
        // plugin columns call, and drives).
        var lister = _lister;
        if (lister is null) return;
        var generation = lister.Reloading();
        ThreadPool.QueueUserWorkItem(_ =>
        {
            try { lister.Reload(generation); }
            catch (Exception ex) { SendLog("listing-pool", "Reloading the listing pool failed: ", ex); }
        });
    }

    /// <summary>The plugins found and which loaded (Plugins.Publish).</summary>
    internal static void SendPlugins(PluginInfo[] plugins) =>
        _pipe?.TrySend(new
        {
            t = "plugins",
            plugins = plugins.Select(p => new
            {
                name = p.Name, version = p.Version, description = p.Description, author = p.Author,
                dir = p.Dir, source = p.Source, status = p.Status, message = p.Message,
                agent = Plugins.AgentText(p),
            }).ToArray(),
        });

    /// <summary>PSReadLine's token colours (escape sequences by token: command, string…), as JSON; see init.ps1.</summary>
    public static void SendColors(string json)
    {
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        _pipe?.TrySend(new { t = "colors", colors = doc.RootElement.Clone() });
    }

    /// <summary>The colour mode chosen in Show-PcIntro (system, light, dark): the app saves it as appTheme.</summary>
    public static void SendTheme(string theme) => _pipe?.TrySend(new { t = "theme", theme });

    public static void Reply(string id, bool ok, object? data, string? error) =>
        _pipe?.TrySend(new { t = "res", id, ok, data, error });

    /// <summary>A failed request: the message for the page, the exception's type and code for the app's log.</summary>
    public static void Reply(string id, Exception ex)
    {
        ex = Unwrap(ex);
        _pipe?.TrySend(new { t = "res", id, ok = false, data = (object?)null, error = ex.Message, errorType = ex.GetType().Name, errorCode = ex.HResult });
    }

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
