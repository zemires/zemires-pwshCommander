// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace PwshCommander.Azure.Auth;

/// <summary>One line from the token helper: <c>{"ready":true,"az":…}</c>, <c>{"id":n,"token":…,"expiresOn":…}</c> or
/// <c>{"id":n,"error":…,"noAz":…}</c>.</summary>
internal sealed record AzHelperReply(int? Id, bool Ready, bool Az, string? Token, DateTimeOffset? ExpiresOn, string? Error, bool NoAz)
{
    public override string ToString() => $"AzHelperReply {{ Id = {Id}, Ready = {Ready}, Az = {Az}, Error = {Error}, NoAz = {NoAz} }}";
}

/// <summary>Tokens from Az (<c>Get-AzAccessToken</c>) through a hidden child pwsh running <c>token-helper.ps1</c>, so
/// Az.Accounts (Azure.Core, MSAL) never loads into this process. The helper starts at the first request and stays;
/// requests are serialized, 30 s each (then it is killed), and one that crashed or hung is restarted at most once a
/// minute.</summary>
public sealed class AzHelperSource : ITokenSource, IDisposable
{
    static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(30);
    static readonly TimeSpan RestartGap = TimeSpan.FromMinutes(1);

    readonly object gate = new();
    Process? process;
    Channel<string>? lines;
    bool az;
    int nextId;
    DateTimeOffset? crashedAt;
    DateTimeOffset? startedAt;
    string? crashReason;
    bool disposed;

    public string Name => "Az";

    internal static AzHelperReply? ParseLine(string line)
    {
        if (string.IsNullOrWhiteSpace(line) || line.TrimStart()[0] != '{') return null;
        JsonObject? o;
        try { o = JsonNode.Parse(line) as JsonObject; }
        catch (JsonException) { return null; }
        if (o == null) return null;
        static bool Bool(JsonNode? n) => n is JsonValue v && v.TryGetValue<bool>(out var b) && b;
        static string? Str(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
        int? id = o["id"] is JsonValue iv && iv.TryGetValue<int>(out var i) ? i : null;
        DateTimeOffset? expires = Str(o["expiresOn"]) is { } e && DateTimeOffset.TryParse(e, System.Globalization.CultureInfo.InvariantCulture,
            System.Globalization.DateTimeStyles.AssumeUniversal, out var d) ? d : null;
        return new AzHelperReply(id, Bool(o["ready"]), Bool(o["az"]), Str(o["token"]), expires, Str(o["error"]), Bool(o["noAz"]));
    }

    internal static string Request(int id, string? tenant, string resource) =>
        new JsonObject { ["id"] = id, ["tenant"] = tenant, ["resource"] = resource }.ToJsonString();

    /// <summary>pwsh.exe: this process when it is pwsh, else the one on PATH (tests, other hosts).</summary>
    internal static string PwshPath()
    {
        var self = Environment.ProcessPath;
        if (self != null && Path.GetFileName(self).Equals("pwsh.exe", StringComparison.OrdinalIgnoreCase)) return self;
        return "pwsh.exe";
    }

    internal static string ScriptPath() =>
        Path.Combine(Path.GetDirectoryName(typeof(AzHelperSource).Assembly.Location) ?? "", "token-helper.ps1");

    public AzureToken Get(string? tenantId, string resource, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(tenantId)) tenantId = null; // PowerShell passes $null to a string as ''
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            EnsureStarted(ct);
            if (!az) throw new TokenUnavailableException("Az.Accounts is not installed");
            var id = ++nextId;
            AzHelperReply? reply;
            try
            {
                process!.StandardInput.WriteLine(Request(id, tenantId, resource));
                process.StandardInput.Flush();
                reply = ReadReply(r => r.Id == id, ct);
            }
            catch (IOException)
            {
                Crashed("the Az token helper stopped");
                throw new TokenUnavailableException("the Az token helper stopped");
            }
            if (reply == null) throw new TokenUnavailableException(crashReason ?? "the Az token helper stopped");
            if (reply.Token is { Length: > 0 } token && reply.ExpiresOn is { } expires) return new AzureToken(token, expires);
            if (reply.NoAz) { az = false; throw new TokenUnavailableException(reply.Error ?? "Az.Accounts is not installed"); }
            var error = reply.Error ?? "Get-AzAccessToken failed";
            var noContext = IsNoContext(error);
            // No context: the helper's in-memory context may be older than a sign-in made since in the terminal, so the
            // next request starts a new helper, which reads the context Az saved. Tenant errors (MFA, Conditional
            // Access, unknown tenant) keep the helper.
            if (ShouldRestart(noContext, DateTimeOffset.UtcNow, startedAt)) Stop();
            throw new TokenUnavailableException(error) { NoContext = noContext };
        }
    }

    static readonly TimeSpan StaleContextGap = TimeSpan.FromSeconds(60);

    /// <summary>Az has no sign-in at all (as opposed to one that fails for a tenant: AADSTS errors).</summary>
    internal static bool IsNoContext(string error) =>
        !error.Contains("AADSTS", StringComparison.OrdinalIgnoreCase) &&
        (error.Contains("Run Connect-AzAccount to login", StringComparison.OrdinalIgnoreCase) ||
         error.Contains("credentials have not been set up", StringComparison.OrdinalIgnoreCase) ||
         error.Contains("No account found in the context", StringComparison.OrdinalIgnoreCase) ||
         error.Contains("No Azure context", StringComparison.OrdinalIgnoreCase) ||
         error.Contains("context is empty", StringComparison.OrdinalIgnoreCase));

    /// <summary>A failed request restarts the helper only for a missing context, and only when the helper is older
    /// than a minute, so failing tenants never cost a restart per listing.</summary>
    internal static bool ShouldRestart(bool noContext, DateTimeOffset now, DateTimeOffset? startedAt) =>
        noContext && (startedAt is not { } s || now - s >= StaleContextGap);

    void EnsureStarted(CancellationToken ct)
    {
        if (process is { HasExited: false }) return;
        if (process != null) Crashed("the Az token helper stopped");
        if (crashedAt is { } at && DateTimeOffset.UtcNow - at < RestartGap)
            throw new TokenUnavailableException(crashReason ?? "the Az token helper stopped");
        var script = ScriptPath();
        if (!File.Exists(script)) throw new TokenUnavailableException("token-helper.ps1 is missing");

        var psi = new ProcessStartInfo(PwshPath())
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
            StandardInputEncoding = new UTF8Encoding(false),
            WorkingDirectory = Path.GetDirectoryName(script)!,
        };
        foreach (var a in new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
                     "-ParentId", Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture) })
            psi.ArgumentList.Add(a);

        Process p;
        try { p = Process.Start(psi) ?? throw new TokenUnavailableException("could not start pwsh for the Az token helper"); }
        catch (System.ComponentModel.Win32Exception ex) { throw new TokenUnavailableException($"could not start pwsh: {ex.Message}"); }

        var channel = Channel.CreateUnbounded<string>(new UnboundedChannelOptions { SingleReader = true, SingleWriter = true });
        var stdout = p.StandardOutput;
        _ = Task.Run(async () =>
        {
            try
            {
                while (await stdout.ReadLineAsync().ConfigureAwait(false) is { } line) channel.Writer.TryWrite(line);
            }
            catch { /* the helper went away */ }
            finally { channel.Writer.TryComplete(); }
        });
        // stderr is drained and dropped: it may only hold Az's own warnings.
        p.ErrorDataReceived += (_, _) => { };
        p.BeginErrorReadLine();

        process = p;
        lines = channel;
        startedAt = DateTimeOffset.UtcNow;
        AzHelperReply? ready;
        try { ready = ReadReply(r => r.Ready, ct); }
        catch (OperationCanceledException) { Stop(); throw; }
        if (ready == null) throw new TokenUnavailableException(crashReason ?? "the Az token helper did not start");
        az = ready.Az;
        if (!az)
        {
            // Not installed: ask again only after the restart gap.
            Stop();
            crashedAt = DateTimeOffset.UtcNow;
            crashReason = "Az.Accounts is not installed";
        }
    }

    /// <summary>Reads lines until one matches; null after a timeout (helper killed) or when the helper ended.</summary>
    AzHelperReply? ReadReply(Func<AzHelperReply, bool> match, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        var reader = lines!.Reader;
        try
        {
            while (true)
            {
                string line;
                try { line = reader.ReadAsync(timeout.Token).AsTask().GetAwaiter().GetResult(); }
                catch (ChannelClosedException) { Crashed("the Az token helper stopped"); return null; }
                if (ParseLine(line) is { } r && match(r)) return r;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            Crashed("the Az token helper did not answer within 30 s");
            return null;
        }
    }

    void Crashed(string reason)
    {
        crashedAt = DateTimeOffset.UtcNow;
        crashReason = reason;
        Stop();
    }

    void Stop()
    {
        var p = process;
        process = null;
        lines = null;
        if (p == null) return;
        try { p.StandardInput.Close(); } catch { }
        try { if (!p.HasExited) p.Kill(true); } catch { }
        p.Dispose();
    }

    public void Dispose()
    {
        lock (gate)
        {
            disposed = true;
            Stop();
        }
    }
}
