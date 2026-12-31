// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Sftp;

/// <summary>A path on the SFTP: drive: the host's folder and the absolute remote path below it (<c>/</c> at the host).
/// <c>.</c> is dropped and <c>..</c> resolved, so a path never leaves its host.</summary>
public sealed record SftpPath(string Host, string Remote)
{
    public static readonly SftpPath Root = new("", "/");

    /// <summary>Parses a provider path, with or without <c>SFTP:</c> or a <c>…::</c> qualifier. Other colons are kept:
    /// they belong to names (and to a typed <c>user@host:port</c>).</summary>
    public static SftpPath Parse(string? path)
    {
        var segments = new List<string>();
        foreach (var s in WithoutQualifier(path ?? "").Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries))
        {
            if (s == ".") continue;
            if (s != "..") segments.Add(s);
            else if (segments.Count > 1) segments.RemoveAt(segments.Count - 1);
        }
        return segments.Count == 0 ? Root : new SftpPath(segments[0], "/" + string.Join('/', segments.Skip(1)));
    }

    internal static string WithoutQualifier(string path)
    {
        // "SFTP::x" or "Module\SFTP::x": only before the first name, since "::" may be in a remote name.
        var q = path.IndexOf("::", StringComparison.Ordinal);
        if (q >= 0 && path[..q].EndsWith(SftpProvider.ProviderName, StringComparison.OrdinalIgnoreCase)) return path[(q + 2)..];
        var drive = SftpProvider.ProviderName + ":";
        return path.StartsWith(drive, StringComparison.OrdinalIgnoreCase) ? path[drive.Length..] : path;
    }

    public bool IsRoot => Host.Length == 0;

    /// <summary>The host's folder itself (the remote <c>/</c>).</summary>
    public bool IsHost => !IsRoot && Remote == "/";

    public string Name => IsHost ? Host : Remote[(Remote.LastIndexOf('/') + 1)..];

    public SftpPath Parent =>
        IsRoot || IsHost ? Root :
        Remote.LastIndexOf('/') is var i and > 0 ? this with { Remote = Remote[..i] } :
        this with { Remote = "/" };

    public SftpPath Child(string name) =>
        IsRoot ? new SftpPath(name, "/") : this with { Remote = Remote == "/" ? "/" + name : Remote + "/" + name };

    public string ToProviderPath() => IsRoot ? "" : IsHost ? Host : Host + Remote.Replace('/', '\\');

    public string Display => "SFTP:\\" + ToProviderPath();

    /// <summary>A path next to a remote one that nothing uses yet: <c>name.what-1a2b3c4d</c>, with the name cut where the
    /// whole would be longer than the 255 bytes file systems allow.</summary>
    internal static string Beside(string remote, string what)
    {
        var i = remote.LastIndexOf('/') + 1;
        var end = $".{what}-{Guid.NewGuid().ToString("N")[..8]}";
        var name = remote[i..];
        while (System.Text.Encoding.UTF8.GetByteCount(name) + end.Length > 255) name = name[..^(name.Length > 1 && char.IsLowSurrogate(name[^1]) ? 2 : 1)];
        return remote[..i] + name + end;
    }

    /// <summary>Whether a remote name can be one path segment.</summary>
    public static bool Addressable(string name) => name.Length > 0 && name is not "." and not ".." && name.IndexOfAny(['\\', '/']) < 0;
}
