// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;

namespace PwshCommander.S3.Auth;

/// <summary>
/// Runs a program hidden (no window, stdin closed, so it can never wait for input) with a time limit; on timeout or
/// cancel the whole process tree is killed. Standard output is kept up to <see cref="MaxOutput"/> characters.
/// </summary>
public static partial class HiddenProcess
{
    public const int MaxOutput = 64 * 1024;

    public sealed record Result(int ExitCode, string Stdout, string Stderr);

    public static Result Run(string file, IEnumerable<string> args, TimeSpan timeout, IDictionary<string, string>? env, CancellationToken ct)
    {
        var psi = new ProcessStartInfo(file)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        if (env != null)
            foreach (var (k, v) in env) psi.Environment[k] = v;

        using var p = Process.Start(psi) ?? throw new CredentialUnavailableException($"could not start {Path.GetFileName(file)}");
        p.StandardInput.Close();
        var stdout = ReadCapped(p.StandardOutput);
        var stderr = ReadCapped(p.StandardError);
        try
        {
            if (!p.WaitForExitAsync(ct).Wait(timeout, ct))
            {
                Kill(p);
                throw new CredentialUnavailableException($"{Path.GetFileName(file)} did not finish within {(int)timeout.TotalSeconds} s");
            }
        }
        catch (OperationCanceledException) { Kill(p); throw; }
        catch (AggregateException e) when (e.InnerException is OperationCanceledException) { Kill(p); throw e.InnerException; }
        var o = stdout.Wait(TimeSpan.FromSeconds(5)) ? stdout.Result : "";
        var err = stderr.Wait(TimeSpan.FromSeconds(2)) ? stderr.Result : "";
        return new Result(p.ExitCode, o, err);
    }

    static async Task<string> ReadCapped(StreamReader reader)
    {
        var sb = new StringBuilder();
        var buffer = new char[4096];
        int n;
        while ((n = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
            if (sb.Length < MaxOutput) sb.Append(buffer, 0, Math.Min(n, MaxOutput - sb.Length));
        return sb.ToString();
    }

    static void Kill(Process p)
    {
        try { if (!p.HasExited) p.Kill(true); } catch { /* gone already */ }
    }

    [GeneratedRegex(@"\b(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}\b|[A-Za-z0-9/+=]{40,}")]
    private static partial Regex SecretLike();

    /// <summary>The first lines of a program's error output, at most 300 characters, with anything that looks like
    /// a key id, secret or token masked.</summary>
    public static string Summary(string stderr, int lines = 3)
    {
        var text = string.Join(' ', stderr.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).Take(lines));
        text = SecretLike().Replace(text, "****");
        return text.Length > 300 ? text[..300] : text;
    }

    /// <summary>
    /// Splits a command line as Windows programs do (CommandLineToArgvW): spaces separate arguments, double quotes
    /// group, <c>\"</c> is a quote, backslashes are literal unless they precede a quote.
    /// </summary>
    public static List<string> Split(string commandLine)
    {
        var args = new List<string>();
        var sb = new StringBuilder();
        var quoted = false;
        var any = false;
        for (var i = 0; i < commandLine.Length; i++)
        {
            var c = commandLine[i];
            if (c == '\\')
            {
                var n = 0;
                while (i < commandLine.Length && commandLine[i] == '\\') { n++; i++; }
                if (i < commandLine.Length && commandLine[i] == '"')
                {
                    sb.Append('\\', n / 2);
                    if (n % 2 == 1) sb.Append('"');
                    else { quoted = !quoted; }
                }
                else
                {
                    sb.Append('\\', n);
                    i--;
                }
                any = true;
                continue;
            }
            if (c == '"')
            {
                if (quoted && i + 1 < commandLine.Length && commandLine[i + 1] == '"') { sb.Append('"'); i++; }
                else quoted = !quoted;
                any = true;
                continue;
            }
            if (char.IsWhiteSpace(c) && !quoted)
            {
                if (any) { args.Add(sb.ToString()); sb.Clear(); any = false; }
                continue;
            }
            sb.Append(c);
            any = true;
        }
        if (any) args.Add(sb.ToString());
        return args;
    }
}
