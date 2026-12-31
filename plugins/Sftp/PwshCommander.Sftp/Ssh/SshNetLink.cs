// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net.Sockets;
using Renci.SshNet;
using Renci.SshNet.Common;
using Renci.SshNet.Sftp;

namespace PwshCommander.Sftp.Ssh;

/// <summary>A connected <see cref="SftpClient"/>, with what it depends on (a jump host's connection).</summary>
internal sealed class SshNetLink(SftpClient client, string host, IReadOnlyList<IDisposable> below) : ISftpLink
{
    const int ParallelLookups = 32;

    public bool IsConnected
    {
        get
        {
            try { return client.IsConnected; }
            catch (ObjectDisposedException) { return false; }
        }
    }

    public string Home => client.WorkingDirectory;

    public IReadOnlyList<RemoteEntry> List(string path, CancellationToken ct) => Run(path, async () =>
    {
        var files = new List<ISftpFile>();
        await foreach (var f in client.ListDirectoryAsync(path, ct).ConfigureAwait(false))
            if (f.Name is not "." and not "..") files.Add(f);
        var entries = new RemoteEntry[files.Count];
        using var slots = new SemaphoreSlim(ParallelLookups);
        await Task.WhenAll(files.Select(async (f, i) =>
        {
            if (!f.Attributes.IsSymbolicLink)
            {
                entries[i] = Entry(f.Name, f.Attributes);
                return;
            }
            await slots.WaitAsync(ct).ConfigureAwait(false);
            try { entries[i] = await Follow(f, ct).ConfigureAwait(false); }
            finally { slots.Release(); }
        })).ConfigureAwait(false);
        return (IReadOnlyList<RemoteEntry>)entries;
    }, ct);

    /// <summary>A link in a listing as its target. SSH.NET resolves a path (SSH_FXP_REALPATH, which follows links) before
    /// it asks for attributes, so asking for the link gives the target.</summary>
    async Task<RemoteEntry> Follow(ISftpFile link, CancellationToken ct)
    {
        try
        {
            var target = await client.GetAsync(link.FullName, ct).ConfigureAwait(false);
            if (!target.Attributes.IsSymbolicLink) return Entry(link.Name, target.Attributes) with { IsLink = true, Target = target.FullName };
        }
        catch (SftpException) { /* dangling, a loop, or not ours to see */ }
        return Entry(link.Name, link.Attributes) with { IsLink = true };
    }

    public RemoteEntry? Stat(string path, CancellationToken ct) => Run(path, async () =>
    {
        try
        {
            var f = await client.GetAsync(path, ct).ConfigureAwait(false);
            var i = path.LastIndexOf('/');
            var entry = Entry(path[(i + 1)..], f.Attributes);
            if (f.Attributes.IsSymbolicLink) return entry with { IsLink = true };
            if (f.FullName == path) return entry;
            // A link is on the way: the item itself, unless its folder resolved leads to the same place.
            var folder = i <= 0 ? "/" : (await client.GetAsync(path[..i], ct).ConfigureAwait(false)).FullName;
            return f.FullName == folder.TrimEnd('/') + "/" + entry.Name ? entry : entry with { IsLink = true, Target = f.FullName };
        }
        catch (SftpPathNotFoundException) { return null; }
    }, ct);

    public Stream OpenRead(string path, CancellationToken ct) =>
        Run(path, async () => (Stream)await client.OpenAsync(path, FileMode.Open, FileAccess.Read, ct).ConfigureAwait(false), ct);

    static RemoteEntry Entry(string name, SftpFileAttributes a)
    {
        var kind = a.IsDirectory ? RemoteKind.Folder
            : a.IsSocket || a.IsNamedPipe || a.IsCharacterDevice || a.IsBlockDevice ? RemoteKind.Other
            : RemoteKind.File;
        return new RemoteEntry(name, kind, kind == RemoteKind.File ? Math.Max(0, a.Size) : 0, a.LastWriteTimeUtc, Mode(a), a.UserId, a.GroupId);
    }

    static string Mode(SftpFileAttributes a)
    {
        static char X(bool execute, bool special, char both) => special ? (execute ? both : char.ToUpperInvariant(both)) : execute ? 'x' : '-';
        return string.Create(9, a, (m, a) =>
        {
            m[0] = a.OwnerCanRead ? 'r' : '-';
            m[1] = a.OwnerCanWrite ? 'w' : '-';
            m[2] = X(a.OwnerCanExecute, a.IsUIDBitSet, 's');
            m[3] = a.GroupCanRead ? 'r' : '-';
            m[4] = a.GroupCanWrite ? 'w' : '-';
            m[5] = X(a.GroupCanExecute, a.IsGroupIDBitSet, 's');
            m[6] = a.OthersCanRead ? 'r' : '-';
            m[7] = a.OthersCanWrite ? 'w' : '-';
            m[8] = X(a.OthersCanExecute, a.IsStickyBitSet, 't');
        });
    }

    T Run<T>(string path, Func<Task<T>> call, CancellationToken ct)
    {
        try { return call().GetAwaiter().GetResult(); }
        catch (Exception e) when (Translate(e, path, ct) is { } translated) { throw translated; }
    }

    /// <summary>SSH.NET's exceptions as ours; null to let one through (a stop included).</summary>
    internal Exception? Translate(Exception e, string path, CancellationToken ct)
    {
        if (ct.IsCancellationRequested) return e is OperationCanceledException ? null : new OperationCanceledException(ct);
        return e switch
        {
            SftpPathNotFoundException => new DirectoryNotFoundException($"There is no {path} on {host}."),
            SftpPermissionDeniedException => new SftpDeniedException($"{host} denied access to {path}.", e),
            SshConnectionException or SocketException or ObjectDisposedException => new SftpDroppedException($"The connection to {host} was closed: {e.Message}", e),
            SshOperationTimeoutException when !IsConnected => new SftpDroppedException($"The connection to {host} was closed: {e.Message}", e),
            SshOperationTimeoutException => new SftpConnectException($"{host} did not answer in time.", e),
            SshException => new IOException($"{host}: {path}: {e.Message}", e),
            _ => null,
        };
    }

    public void Dispose() => Close([client, .. below]);

    /// <summary>Closes connections, top first. Closing one that is gone may throw or wait; nobody can do anything about it.</summary>
    internal static void Close(IEnumerable<IDisposable> all)
    {
        foreach (var d in all)
        {
            try { d.Dispose(); }
            catch (Exception e) when (e is SshException or SocketException or IOException or ObjectDisposedException or InvalidOperationException) { }
        }
    }
}
