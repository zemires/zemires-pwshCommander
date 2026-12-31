// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text.RegularExpressions;
using PwshCommander.Bridge;

namespace PwshCommander.Sftp.Config;

/// <summary>
/// The OpenSSH command for a terminal on a host, as PowerShell text. Two shells read it: PowerShell here, and the
/// server's, which gets everything after the host as one line. Both quotings are needed, the server's inside.
/// </summary>
internal static partial class SshCommand
{
    [GeneratedRegex(@"^[A-Za-z0-9._@-]+$")]
    private static partial Regex Plain();

    /// <summary>A server on Windows shows its drives as <c>/C:/…</c>; its shell knows neither that nor <c>$SHELL</c>.</summary>
    [GeneratedRegex(@"^/[A-Za-z]:(/|$)")]
    private static partial Regex WindowsPath();

    /// <param name="folder">The remote folder to start in; null: where the server puts the user.</param>
    public static string For(SftpHost host, string? folder)
    {
        // A host of the config: ssh finds everything there itself, as for "ssh web01" typed by hand.
        var target = host.Source == HostSource.Config ? host.Alias : $"{host.User}@{host.Alias}";
        if (target.StartsWith('-')) throw new ArgumentException($"ssh would take the host's name '{target}' for an option.");
        var to = (host.Source == HostSource.Config ? "" : $"-p {host.Port} ") + (Plain().IsMatch(target) ? target : Engine.Quote(target));
        if (folder == null || WindowsPath().IsMatch(folder)) return "ssh " + to;
        if (folder.Any(char.IsControl)) throw new ArgumentException("The folder's name holds control characters: open the terminal in the folder above.");
        return $"ssh -t {to} {Engine.Quote($"cd '{folder.Replace("'", @"'\''")}' && exec $SHELL -l")}";
    }
}
