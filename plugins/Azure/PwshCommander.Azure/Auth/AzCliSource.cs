// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace PwshCommander.Azure.Auth;

/// <summary>Tokens from the Azure CLI: <c>az account get-access-token --resource r [--tenant t] -o json</c>
/// (<c>az.cmd</c> on PATH, no window, 30 s).</summary>
public sealed partial class AzCliSource : ITokenSource
{
    static readonly TimeSpan Timeout = TimeSpan.FromSeconds(30);

    public string Name => "Azure CLI";

    /// <summary>az.cmd runs through cmd.exe, which re-parses its command line: only plain tenant ids, domains and
    /// resource URLs go there.</summary>
    [GeneratedRegex(@"^[A-Za-z0-9][A-Za-z0-9.\-]*$")]
    private static partial Regex TenantPattern();

    [GeneratedRegex(@"^https://[A-Za-z0-9.\-]+(:\d+)?/[A-Za-z0-9.\-/]*$")]
    private static partial Regex ResourcePattern();

    internal static bool SafeArg(string tenant) => TenantPattern().IsMatch(tenant);

    internal static string? FindAz()
    {
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var p = Path.Combine(dir.Trim().Trim('"'), "az.cmd");
                if (File.Exists(p)) return p;
            }
            catch (ArgumentException) { }
        }
        return null;
    }

    internal static AzureToken Parse(string json)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        var token = root.TryGetProperty("accessToken", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
        if (string.IsNullOrEmpty(token)) throw new TokenUnavailableException("the Azure CLI gave no token");
        DateTimeOffset? expires = null;
        if (root.TryGetProperty("expires_on", out var e))
        {
            if (e.ValueKind == JsonValueKind.Number && e.TryGetInt64(out var secs)) expires = DateTimeOffset.FromUnixTimeSeconds(secs);
            else if (e.ValueKind == JsonValueKind.String && long.TryParse(e.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out secs))
                expires = DateTimeOffset.FromUnixTimeSeconds(secs);
        }
        if (expires == null && root.TryGetProperty("expiresOn", out var local) && local.ValueKind == JsonValueKind.String &&
            DateTime.TryParse(local.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeLocal, out var d))
            expires = new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Local));
        if (expires == null) throw new TokenUnavailableException("the Azure CLI gave no expiry");
        return new AzureToken(token, expires.Value);
    }

    public AzureToken Get(string? tenantId, string resource, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(tenantId)) tenantId = null; // PowerShell passes $null to a string as ''
        if (tenantId != null && !SafeArg(tenantId)) throw new TokenUnavailableException("not a tenant id or domain");
        if (!ResourcePattern().IsMatch(resource)) throw new TokenUnavailableException("not a resource URL");
        var az = FindAz() ?? throw new TokenUnavailableException("Azure CLI not installed");

        var psi = new ProcessStartInfo(az)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };
        foreach (var a in new[] { "account", "get-access-token", "--resource", resource })
            psi.ArgumentList.Add(a);
        if (tenantId != null) { psi.ArgumentList.Add("--tenant"); psi.ArgumentList.Add(tenantId); }
        psi.ArgumentList.Add("-o");
        psi.ArgumentList.Add("json");
        psi.Environment["AZURE_CORE_NO_COLOR"] = "true";
        psi.Environment["AZURE_CORE_ONLY_SHOW_ERRORS"] = "true";

        using var p = Process.Start(psi) ?? throw new TokenUnavailableException("could not start the Azure CLI");
        p.StandardInput.Close();
        var stdout = p.StandardOutput.ReadToEndAsync(ct);
        var stderr = p.StandardError.ReadToEndAsync(ct);
        try
        {
            if (!p.WaitForExitAsync(ct).Wait(Timeout, ct))
            {
                Kill(p);
                throw new TokenUnavailableException("the Azure CLI did not answer within 30 s");
            }
        }
        catch (OperationCanceledException) { Kill(p); throw; }
        if (p.ExitCode != 0)
        {
            var err = stderr.Wait(TimeSpan.FromSeconds(2)) ? FirstLine(stderr.Result) : "";
            throw new TokenUnavailableException(err.Length > 0 ? err : $"az exited with code {p.ExitCode}");
        }
        return Parse(stdout.GetAwaiter().GetResult());
    }

    static string FirstLine(string text)
    {
        var line = text.Split('\n').Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0) ?? "";
        return line.Length > 300 ? line[..300] : line;
    }

    static void Kill(Process p)
    {
        try { if (!p.HasExited) p.Kill(true); } catch { }
    }
}
