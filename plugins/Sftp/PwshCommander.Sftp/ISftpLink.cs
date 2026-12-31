// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Sftp;

/// <summary>The host cannot be reached, its connection failed, or its settings are not supported.</summary>
public class SftpConnectException(string message, Exception? inner = null) : IOException(message, inner);

/// <summary>A connection that was open is gone: the call may be tried again on a new one.</summary>
public sealed class SftpDroppedException(string message, Exception? inner = null) : SftpConnectException(message, inner);

/// <summary>The host needs the user: a passphrase, a password, a yes to its key. The message names the command.</summary>
public sealed class SftpSignInException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>The host's key is not the known one, or revoked. Nothing here overrides that.</summary>
public sealed class SftpHostKeyException(string message) : Exception(message);

/// <summary>The server denied access to a path.</summary>
public sealed class SftpDeniedException(string message, Exception? inner = null) : UnauthorizedAccessException(message, inner);

/// <summary>The server said no without a usable reason ("Failure"), or does not support the request.</summary>
public sealed class SftpRefusedException(string message, Exception? inner = null) : IOException(message, inner);

public enum RemoteKind { File, Folder, Other }

/// <summary>An item as the server describes it. For a link, everything but <paramref name="IsLink"/> and
/// <paramref name="Target"/> is its target's (its own when the target is gone).</summary>
/// <param name="Kind">Other: a device, a FIFO or a socket.</param>
/// <param name="Mode">Permissions as <c>rwxr-xr-x</c>.</param>
/// <param name="Target">Where a link leads (resolved), else null.</param>
public sealed record RemoteEntry(string Name, RemoteKind Kind, long Length, DateTime LastWriteUtc, string Mode, int UserId, int GroupId,
    bool IsLink = false, string? Target = null);

/// <summary>An open SFTP connection. Paths are absolute remote paths. Calls may run at the same time. What changes an item
/// changes the item at the path itself: a link, never its target.</summary>
public interface ISftpLink : IDisposable
{
    bool IsConnected { get; }

    /// <summary>The folder the server starts in.</summary>
    string Home { get; }

    /// <summary>The folder's items, without <c>.</c> and <c>..</c>; <see cref="DirectoryNotFoundException"/> when there is none.</summary>
    IReadOnlyList<RemoteEntry> List(string path, CancellationToken ct);

    /// <summary>The item at a path (a link's target), or null.</summary>
    RemoteEntry? Stat(string path, CancellationToken ct);

    /// <summary>A seekable stream.</summary>
    Stream OpenRead(string path, CancellationToken ct);

    /// <summary>Makes an empty file where there is none.</summary>
    void CreateFile(string path, CancellationToken ct);

    /// <summary>Writes <paramref name="length"/> bytes of a stream to a file, new (<paramref name="create"/>: fails when there
    /// is one) or replacing what is in it. Reads and reports the bytes written on the calling thread.</summary>
    void Write(string path, bool create, Stream source, long length, Action<long> progress, CancellationToken ct);

    /// <summary>Whether <see cref="CopyData"/> works here.</summary>
    bool CanCopyData { get; }

    /// <summary>Has the server copy a file's bytes into a file that is there.</summary>
    void CopyData(string from, string to, long length, CancellationToken ct);

    /// <summary>Sets a file's permissions (<c>rwxr-xr-x</c>) and time, those that are given.</summary>
    void SetAttributes(string path, string? mode, DateTime? lastWriteUtc, CancellationToken ct);

    /// <summary>Renames or moves a file, link or folder. Something at the new path is an error, unless
    /// <paramref name="replace"/> (files only).</summary>
    void Rename(string from, string to, bool replace, CancellationToken ct);

    void CreateFolder(string path, CancellationToken ct);

    void DeleteFile(string path, CancellationToken ct);

    /// <summary>Deletes an empty folder.</summary>
    void DeleteFolder(string path, CancellationToken ct);
}
