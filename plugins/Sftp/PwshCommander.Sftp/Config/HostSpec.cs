// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Text.RegularExpressions;

namespace PwshCommander.Sftp.Config;

/// <summary>A host as typed: <c>[user@]host[:port]</c>, or with <c>#port</c> as in a folder's name (PowerShell reads
/// <c>a:b</c> as a drive).</summary>
public sealed partial record HostSpec(string? User, string Host, int? Port)
{
    // Neither part may start with "-": both end up on ssh's command line.
    [GeneratedRegex(@"^(?:(?<user>[^\s\\/:#*?""<>|-][^\s\\/:#*?""<>|]*)@)?(?<host>[A-Za-z0-9_][A-Za-z0-9._-]*)(?:[:#](?<port>\d{1,5}))?$")]
    private static partial Regex Pattern();

    public const string Expected = "user@host or user@host:port (an IPv6 address needs a Host entry in ~/.ssh/config)";

    public static bool TryParse(string? text, out HostSpec spec)
    {
        spec = null!;
        var m = Pattern().Match((text ?? "").Trim());
        if (!m.Success) return false;
        int? port = null;
        if (m.Groups["port"].Success)
        {
            port = int.Parse(m.Groups["port"].Value, CultureInfo.InvariantCulture);
            if (port is < 1 or > 65535) return false;
        }
        spec = new HostSpec(m.Groups["user"].Success ? m.Groups["user"].Value : null, m.Groups["host"].Value, port);
        return true;
    }

    /// <summary>The name of the host's folder: one path segment without a colon.</summary>
    public string Folder => (User == null ? "" : User + "@") + Host + (Port is { } p and not 22 ? "#" + p : "");
}
