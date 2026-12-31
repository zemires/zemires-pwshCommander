// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Sftp;

/// <summary>
/// An item of the SFTP: drive (PSTypeName <see cref="TypeName"/>): a host, or a folder, file or other thing on it.
/// Properties that do not apply to the kind are null. A link has its target's properties. <see cref="LastWriteTime"/> is
/// local time.
/// </summary>
public sealed class SftpItem
{
    public const string TypeName = "PwshCommander.Sftp.Item";

    public string Name { get; init; } = "";
    public bool PSIsContainer { get; init; }
    /// <summary>Host, Folder, File or Other (a device, a FIFO, a socket).</summary>
    public string Kind { get; init; } = "";
    public long? Length { get; init; }
    public DateTime? LastWriteTime { get; init; }

    // Host
    public string? HostName { get; init; }
    public string? User { get; init; }
    public int? Port { get; init; }
    /// <summary>Where the host comes from: ssh config, remembered, typed.</summary>
    public string? Source { get; init; }
    public bool? Connected { get; init; }

    // On a host
    /// <summary>The absolute remote path.</summary>
    public string? RemotePath { get; init; }
    /// <summary>Permissions, <c>rwxr-xr-x</c>.</summary>
    public string? Mode { get; init; }
    public int? UserId { get; init; }
    public int? GroupId { get; init; }
    public bool? IsLink { get; init; }
    /// <summary>Where a link leads, resolved; null when its target is gone.</summary>
    public string? Target { get; init; }

    /// <summary><c>sftp://user@host:port/path</c>.</summary>
    public string? Url { get; init; }

    public override string ToString() => Name;
}
