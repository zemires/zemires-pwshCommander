// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO.Pipes;
using System.Management.Automation;
using System.Management.Automation.Runspaces;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace PwshCommander.Bridge;

// Elevated commands, the way Total Commander does it: the first Invoke-PcAdmin starts a hidden pwsh
// "as administrator" (one UAC prompt), which stays for the session. Commands go to it over a named pipe;
// output, errors, warnings and progress come back and are written by the cmdlet in the user's session,
// so they show in the terminal and set $? like any other command.
//
// The pipe is created by this (unelevated) session with one instance only. Both ends check the other's
// process id (GetNamedPipeClientProcessId/ServerProcessId), so neither a process squatting on the pipe
// name nor another client can talk to the elevated helper. Messages are newline-delimited JSON (JsonLines).

internal static class AdminNative
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetNamedPipeClientProcessId(SafeHandle pipe, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetNamedPipeServerProcessId(SafeHandle pipe, out uint processId);

    public static bool IsElevated()
    {
        using var id = WindowsIdentity.GetCurrent();
        return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
    }
}

/// <summary>The unelevated session's side: starts the helper and keeps the connection.</summary>
internal static class AdminClient
{
    private static readonly object Lock = new();
    private static JsonLines? _io;
    private static Process? _process;

    public static bool Running
    {
        get { lock (Lock) return _io is { Connected: true } && _process is { HasExited: false }; }
    }

    /// <summary>The connection, starting the helper (UAC prompt) when there is none.</summary>
    public static JsonLines Ensure()
    {
        lock (Lock)
        {
            if (_io is { Connected: true } && _process is { HasExited: false }) return _io;
            Reset(notify: false);

            var name = "pwshCommander-admin-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
            var server = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance);
            try
            {
                var dll = typeof(AdminClient).Assembly.Location;
                var helpers = Path.Combine(Path.GetDirectoryName(dll)!, "helpers.ps1");
                // Plugins load too (minus disabledPlugins), so plugin functions work elevated.
                // An elevated process does not get this session's environment.
                var log = Environment.GetEnvironmentVariable("PWSHCMD_LOG") == "off" ? "$env:PWSHCMD_LOG = 'off'; " : "";
                var script = log + $"Import-Module {Engine.Quote(dll)}; . {Engine.Quote(helpers)}; {Plugins.AdminBootstrap()}; [PwshCommander.Bridge.AdminHost]::Serve({Engine.Quote(name)}, {Environment.ProcessId}, $ExecutionContext.SessionState, $Host)";
                var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
                // Tests run the same path without a UAC prompt.
                var elevate = Environment.GetEnvironmentVariable("PWSHCMD_ADMIN_NOELEVATE") != "1";
                var start = new ProcessStartInfo
                {
                    FileName = Environment.ProcessPath ?? "pwsh.exe", // the same pwsh as this session
                    Arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand " + encoded,
                    UseShellExecute = true,
                    Verb = elevate ? "runas" : "",
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                Process process;
                try
                {
                    process = Process.Start(start) ?? throw new InvalidOperationException("The administrator helper did not start.");
                }
                catch (Win32Exception ex) when (ex.NativeErrorCode == 1223)
                {
                    throw new OperationCanceledException("Running as administrator was cancelled.");
                }

                var connect = server.WaitForConnectionAsync();
                var deadline = Stopwatch.StartNew();
                while (!connect.Wait(100))
                {
                    if (process.HasExited) throw new InvalidOperationException($"The administrator helper exited (code {process.ExitCode}).");
                    if (deadline.Elapsed > TimeSpan.FromSeconds(30))
                    {
                        try { process.Kill(); } catch { /* elevated: may be denied */ }
                        throw new TimeoutException("The administrator helper did not connect.");
                    }
                }
                if (!AdminNative.GetNamedPipeClientProcessId(server.SafePipeHandle, out var pid) || pid != process.Id)
                    throw new InvalidOperationException("An unexpected process connected to the administrator pipe.");

                var io = new JsonLines(server);
                var hello = io.Read();
                if (hello is not { } h || h.GetProperty("t").GetString() != "hello")
                    throw new InvalidOperationException("The administrator helper did not answer.");
                if (elevate && !(h.TryGetProperty("elevated", out var el) && el.GetBoolean()))
                {
                    io.Dispose();
                    throw new InvalidOperationException("The helper is not elevated: this account cannot run as administrator.");
                }

                process.EnableRaisingEvents = true;
                process.Exited += (_, _) => { lock (Lock) if (ReferenceEquals(_process, process)) Reset(notify: true); };
                _io = io;
                _process = process;
                Engine.Send(new { t = "admin", running = true });
                return io;
            }
            catch
            {
                server.Dispose();
                throw;
            }
        }
    }

    /// <summary>Asks a running command to stop (Ctrl+C); drops the helper if it does not answer.</summary>
    public static void SendStop(string id)
    {
        JsonLines? io;
        lock (Lock) io = _io;
        if (io is null) return;
        try { io.Send(new { t = "stop", id }); }
        catch (IOException) { Stop(); }
    }

    /// <summary>Ends the helper (Stop-PcAdmin, or when it broke).</summary>
    public static void Stop()
    {
        lock (Lock)
        {
            try { _io?.Send(new { t = "exit" }); } catch { /* gone already */ }
            Reset(notify: true);
        }
    }

    private static void Reset(bool notify)
    {
        var was = _io is not null;
        _io?.Dispose();
        _io = null;
        _process = null;
        if (notify && was) Engine.Send(new { t = "admin", running = false });
    }
}

/// <summary>Runs a script block in the elevated helper; its output and errors show here.</summary>
/// <example>Invoke-PcAdmin { Copy-Item -LiteralPath $selPaths -Destination 'C:\Program Files\Tool' }</example>
[Cmdlet(VerbsLifecycle.Invoke, "PcAdmin")]
[OutputType(typeof(string))]
public sealed class InvokePcAdminCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    public ScriptBlock ScriptBlock { get; set; } = null!;

    private volatile string? _id;

    protected override void EndProcessing()
    {
        JsonLines io;
        try { io = AdminClient.Ensure(); }
        catch (Exception ex)
        {
            if (ex is not OperationCanceledException) Engine.SendLog("admin-start", "Administrator helper: ", ex);
            ThrowTerminatingError(new ErrorRecord(ex, "PcAdminStart",
                ex is OperationCanceledException ? ErrorCategory.OperationStopped : ErrorCategory.ResourceUnavailable, null));
            return;
        }

        var id = Guid.NewGuid().ToString("N");
        _id = id;
        int width;
        try { width = Host.UI.RawUI.BufferSize.Width; } catch { width = 120; }
        var location = SessionState.Path.CurrentFileSystemLocation.ProviderPath;
        try
        {
            io.Send(new { t = "run", id, script = ScriptBlock.ToString(), location, width, sel = Selection.Snapshot() });
        }
        catch (IOException ex)
        {
            AdminClient.Stop();
            ThrowTerminatingError(new ErrorRecord(ex, "PcAdminGone", ErrorCategory.ResourceUnavailable, null));
        }

        while (true)
        {
            if (io.Read() is not { } m)
            {
                AdminClient.Stop();
                var gone = new IOException("The administrator helper ended.");
                Engine.SendLog("admin-ended", "", gone);
                WriteError(new ErrorRecord(gone, "PcAdminGone", ErrorCategory.ResourceUnavailable, null));
                return;
            }
            if (m.TryGetProperty("id", out var mid) && mid.GetString() != id) continue;
            string S(string n) => m.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
            switch (S("t"))
            {
                case "out":
                    WriteObject(S("text"));
                    break;
                case "err":
                    var category = Enum.TryParse<ErrorCategory>(S("category"), out var c) ? c : ErrorCategory.NotSpecified;
                    WriteError(new ErrorRecord(new AdminException(S("text")), S("fqid") is { Length: > 0 } f ? f : "PcAdmin", category, S("target") is { Length: > 0 } t ? t : null));
                    break;
                case "warn":
                    WriteWarning(S("text"));
                    break;
                case "info":
                    WriteInformation(new HostInformationMessage { Message = S("text") }, new[] { "PSHOST" });
                    break;
                case "progress":
                    WriteProgress(ToRecord(m));
                    break;
                case "overwrite":
                    // A command in the helper asks whether to overwrite: the app answers, the helper goes on.
                    var answer = Overwrite.Relay(m, () => Stopping);
                    try { io.Send(new { t = "answer", ask = S("ask"), answer }); }
                    catch (IOException) { /* the helper went away: the next Read says so */ }
                    break;
                case "done":
                    return;
            }
        }
    }

    protected override void StopProcessing()
    {
        if (_id is { } id) AdminClient.SendStop(id);
    }

    private static ProgressRecord ToRecord(JsonElement m)
    {
        string S(string n) => m.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
        int I(string n, int d) => m.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : d;
        var activity = S("activity");
        var status = S("status");
        return new ProgressRecord(I("activityId", 0), activity.Length > 0 ? activity : " ", status.Length > 0 ? status : " ")
        {
            ParentActivityId = I("parentId", -1),
            PercentComplete = I("percent", -1),
            SecondsRemaining = I("seconds", -1),
            CurrentOperation = S("operation") is { Length: > 0 } o ? o : null,
            RecordType = S("type") == "Completed" ? ProgressRecordType.Completed : ProgressRecordType.Processing,
        };
    }
}

/// <summary>An error reported by a command in the administrator helper.</summary>
public sealed class AdminException(string message) : Exception(message);

/// <summary>Ends the administrator helper; the next Invoke-PcAdmin starts a new one (with a UAC prompt).</summary>
[Cmdlet(VerbsLifecycle.Stop, "PcAdmin")]
public sealed class StopPcAdminCommand : PSCmdlet
{
    protected override void EndProcessing() => AdminClient.Stop();
}

/// <summary>
/// The helper's own log, for when it cannot reach the session: %TEMP%\pwshCommander\admin-helper-YYYY-MM-DD.log, JSON
/// lines, 30 days, by the rules of the app's log (src-tauri/src/applog.rs): the types and codes of the exceptions and
/// the names of our methods, never a message, which may hold paths or commands.
/// </summary>
internal static class AdminLog
{
    private const int Days = 30;

    public static void Write(Exception ex)
    {
        try
        {
            var now = DateTime.UtcNow;
            var dir = Path.Combine(Path.GetTempPath(), "pwshCommander");
            Directory.CreateDirectory(dir);
            // The app deletes them too (applog.rs), but not from the TEMP of another administrator's account.
            foreach (var f in Directory.EnumerateFiles(dir, "admin-helper-*.log"))
            {
                if (DateTime.TryParseExact(Path.GetFileNameWithoutExtension(f)["admin-helper-".Length..], "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var day)
                    && day <= now.Date.AddDays(-Days)) File.Delete(f);
            }
            if (Environment.GetEnvironmentVariable("PWSHCMD_LOG") == "off") return;
            File.AppendAllText(Path.Combine(dir, $"admin-helper-{now.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)}.log"), Line(ex, now) + "\n");
        }
        catch { /* nowhere to report */ }
    }

    private static string Line(Exception ex, DateTime now)
    {
        var errors = new List<string>();
        for (Exception? e = ex; e is not null && errors.Count < 5; e = e.InnerException) errors.Add($"{e.GetType().Name} 0x{e.HResult:X8}");
        var at = new StackTrace(ex).GetFrames()
            .Select(f => f.GetMethod())
            .Where(m => m?.DeclaringType?.Assembly == typeof(AdminLog).Assembly)
            .Select(m => $"{m!.DeclaringType!.Name}.{m.Name}")
            .Take(8);
        return System.Text.Json.JsonSerializer.Serialize(new
        {
            ts = now.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture), level = "error", @event = "admin_helper_failed", errors, at,
        });
    }
}

/// <summary>The elevated helper's side, started by AdminClient: runs commands until the pipe closes.</summary>
public static class AdminHost
{
    /// <summary>Called on the helper's pipeline thread; returns when the session that started it goes away.</summary>
    public static void Serve(string pipeName, int serverPid, SessionState session, System.Management.Automation.Host.PSHost host)
    {
        try { ServeCore(pipeName, serverPid, session, host); }
        catch (Exception ex)
        {
            // Hidden window: leave a trace for "the administrator helper ended".
            AdminLog.Write(ex);
        }
    }

    // The command being run: where warnings, Write-Host text and progress go (they reach the host directly,
    // not the nested pipeline's streams).
    private static JsonLines? _io;
    private static string? _runId;
    private static readonly Dictionary<(long, int), long> ProgressSent = new();
    private static readonly Stopwatch Clock = Stopwatch.StartNew();

    /// <summary>Called by the wrapper script for each warning (3>&amp;1) of the command.</summary>
    public static void Warn(WarningRecord r) => Send(new { t = "warn", id = _runId, text = r.Message });

    /// <summary>Called by the wrapper script for each information record (6>&amp;1), Write-Host included.</summary>
    public static void Info(InformationRecord r) => Send(new { t = "info", id = _runId, text = r.MessageData?.ToString() ?? "" });

    private static void Send(object message)
    {
        try { _io?.Send(message); } catch (IOException) { /* the session went away */ }
    }

    /// <summary>
    /// In the helper: sends an overwrite question to the session (Overwrite.Ask), tagged with the running
    /// command; null outside the helper. The answer comes back as <c>{t:'answer'}</c> through the reader.
    /// </summary>
    internal static Func<object, bool>? SendAsk => _io is null ? null : AskSession;

    private static bool AskSession(object message)
    {
        // The question's fields plus the id of the command, so Invoke-PcAdmin takes it as its own.
        var json = System.Text.Json.JsonSerializer.SerializeToElement(message);
        var fields = json.EnumerateObject().ToDictionary(p => p.Name, p => (object?)p.Value);
        fields["id"] = _runId;
        try
        {
            _io!.Send(fields);
            return true;
        }
        catch (IOException) { return false; }
    }

    private static void SendProgress(long source, ProgressRecord r)
    {
        // Cmdlets can report thousands of records a second; the app redraws every 120 ms anyway.
        var key = (source, r.ActivityId);
        var now = Clock.ElapsedMilliseconds;
        lock (ProgressSent)
        {
            if (r.RecordType != ProgressRecordType.Completed && ProgressSent.TryGetValue(key, out var last) && now - last < 100) return;
            ProgressSent[key] = now;
        }
        Send(new
        {
            t = "progress", id = _runId, activityId = r.ActivityId, parentId = r.ParentActivityId, activity = r.Activity,
            status = r.StatusDescription, operation = r.CurrentOperation, percent = r.PercentComplete,
            seconds = r.SecondsRemaining, type = r.RecordType.ToString(),
        });
    }

    private static void ServeCore(string pipeName, int serverPid, SessionState session, System.Management.Automation.Host.PSHost host)
    {
        using var io = JsonLines.Connect(pipeName, 10000,
            client => AdminNative.GetNamedPipeServerProcessId(client.SafePipeHandle, out var pid) && pid == serverPid);
        _io = io;
        Selection.Register(session.PSVariable);
        Progress.Forward = SendProgress;
        Progress.Install(host);
        io.Send(new { t = "hello", pid = Environment.ProcessId, elevated = AdminNative.IsElevated() });

        var queue = new BlockingCollection<JsonElement>();
        PowerShell? current = null;
        string? currentId = null;
        var reader = new Thread(() =>
        {
            while (io.Read(onBadLine: _ => { }) is { } m)
            {
                if (m.ValueKind != JsonValueKind.Object || !m.TryGetProperty("t", out var te)) continue;
                var t = te.ValueKind == JsonValueKind.String ? te.GetString() : null;
                if (t == "exit") break;
                if (t == "answer")
                {
                    string F(string n) => m.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
                    try { Overwrite.Answer(F("ask"), F("answer")); } catch { /* stopped meanwhile */ }
                    continue;
                }
                if (t == "stop")
                {
                    var ps = current;
                    if (ps is not null && m.TryGetProperty("id", out var sid) && sid.GetString() == currentId) ps.BeginStop(null, null);
                    continue;
                }
                queue.Add(m);
            }
            queue.CompleteAdding();
            Overwrite.CancelAll();
            current?.BeginStop(null, null);
        })
        { IsBackground = true, Name = "pwshCommander admin reader" };
        reader.Start();

        foreach (var m in queue.GetConsumingEnumerable())
        {
            var id = m.GetProperty("id").GetString()!;
            using var ps = PowerShell.Create(RunspaceMode.CurrentRunspace);
            currentId = id;
            _runId = id;
            current = ps;
            try { Run(ps, io, id, m); }
            catch (IOException) { break; }
            finally
            {
                current = null;
                lock (ProgressSent) ProgressSent.Clear();
            }
        }
    }

    private static void Run(PowerShell ps, JsonLines io, string id, JsonElement m)
    {
        void Err(ErrorRecord r) => io.Send(new
        {
            t = "err", id, text = r.Exception?.Message ?? r.ToString(), category = r.CategoryInfo.Category.ToString(),
            fqid = r.FullyQualifiedErrorId, target = r.TargetObject?.ToString(),
        });

        if (m.TryGetProperty("sel", out var sel)) Selection.Update(sel);
        var width = m.TryGetProperty("width", out var w) && w.ValueKind == JsonValueKind.Number ? Math.Max(40, w.GetInt32()) : 120;

        ps.AddCommand("Set-Location").AddParameter("LiteralPath", m.GetProperty("location").GetString());
        // Warnings and information (Write-Host) would go to the hidden console: merge them into the output
        // and hand them over before formatting. Errors stay on the error stream (keeps $? and categories).
        var wrapper = "& {\n" + m.GetProperty("script").GetString() + "\n} 3>&1 6>&1 | & { process {\n" +
            "  if ($_ -is [System.Management.Automation.WarningRecord]) { [PwshCommander.Bridge.AdminHost]::Warn($_) }\n" +
            "  elseif ($_ -is [System.Management.Automation.InformationRecord]) { [PwshCommander.Bridge.AdminHost]::Info($_) }\n" +
            "  else { $_ } } }";
        ps.AddStatement().AddScript(wrapper).AddCommand("Out-String").AddParameter("Stream").AddParameter("Width", width);

        ps.Streams.Error.DataAdded += (_, e) => Err(ps.Streams.Error[e.Index]);
        // Usually empty (they reach the host), but forwarded in case a command writes them to the streams.
        ps.Streams.Progress.DataAdded += (_, e) => SendProgress(0, ps.Streams.Progress[e.Index]);

        var output = new PSDataCollection<PSObject>();
        output.DataAdded += (_, e) => io.Send(new { t = "out", id, text = output[e.Index]?.ToString() ?? "" });
        try
        {
            ps.Invoke(null, output);
        }
        catch (Exception ex) when (ex is not IOException)
        {
            var rec = (ex as IContainsErrorRecord)?.ErrorRecord ?? new ErrorRecord(ex, "PcAdminFailed", ErrorCategory.NotSpecified, null);
            Err(rec);
        }
        io.Send(new { t = "done", id });
    }
}
