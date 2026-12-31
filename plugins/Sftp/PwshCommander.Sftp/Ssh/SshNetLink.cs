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
    /// <summary>Copied by the server at a time: OpenSSH answers nothing else on the connection meanwhile.</summary>
    const long CopyBlock = 32L << 20;
    static readonly TimeSpan CopyLimit = TimeSpan.FromMinutes(5);

    readonly RawSftp raw = new(client);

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
            try { entries[i] = await Follow(f.Name, f.FullName, f.Attributes, ct).ConfigureAwait(false); }
            finally { slots.Release(); }
        })).ConfigureAwait(false);
        return (IReadOnlyList<RemoteEntry>)entries;
    }, ct);

    /// <summary>A link as its target. SSH.NET resolves a path (SSH_FXP_REALPATH, which follows links) before it asks for
    /// attributes, so asking it for the link gives the target.</summary>
    async Task<RemoteEntry> Follow(string name, string path, SftpFileAttributes own, CancellationToken ct)
    {
        try
        {
            var target = await client.GetAsync(path, ct).ConfigureAwait(false);
            if (!target.Attributes.IsSymbolicLink) return Entry(name, target.Attributes) with { IsLink = true, Target = target.FullName };
        }
        catch (SftpException) { /* dangling, a loop, or not ours to see */ }
        return Entry(name, own) with { IsLink = true };
    }

    public RemoteEntry? Stat(string path, CancellationToken ct) => Run(path, async () =>
    {
        try
        {
            var own = await raw.LStat(path, ct).ConfigureAwait(false);
            var name = path[(path.LastIndexOf('/') + 1)..];
            return own.IsSymbolicLink ? await Follow(name, path, own, ct).ConfigureAwait(false) : Entry(name, own);
        }
        catch (SftpPathNotFoundException) { return null; }
    }, ct);

    public Stream OpenRead(string path, CancellationToken ct) =>
        Run(path, async () => (Stream)await client.OpenAsync(path, FileMode.Open, FileAccess.Read, ct).ConfigureAwait(false), ct);

    // ---- changes

    static string Folder(string path) => path.LastIndexOf('/') is var i and > 0 ? path[..i] : "/";

    // The new file's own name says nothing to the user: errors name its folder.
    public void CreateFile(string path, CancellationToken ct) => Run(Folder(path), async () =>
    {
        await (await client.OpenAsync(path, FileMode.CreateNew, FileAccess.Write, ct).ConfigureAwait(false)).DisposeAsync().ConfigureAwait(false);
        return true;
    }, ct);

    public void Write(string path, bool create, Stream source, long length, Action<long> progress, CancellationToken ct)
    {
        var input = new UploadSource(source, length, progress, ct);
        // Sends block after block without waiting for each answer. Synchronous, so that the source is read on this thread.
        Run(Folder(path), () =>
        {
            client.UploadFile(input, path, canOverride: !create, n => input.Confirm((long)n));
            return Task.FromResult(true);
        }, ct);
        input.Check();
    }

    public bool CanCopyData => raw.CanCopyData;

    public void CopyData(string from, string to, long length, CancellationToken ct) => Run(from, async () =>
    {
        await using var source = await client.OpenAsync(from, FileMode.Open, FileAccess.Read, ct).ConfigureAwait(false);
        await using var target = await client.OpenAsync(to, FileMode.Open, FileAccess.Write, ct).ConfigureAwait(false);
        for (long done = 0; done < length; done += CopyBlock)
        {
            // A length of 0 would mean "to the end".
            var status = await raw.CopyData(source.Handle, target.Handle, (ulong)done, (ulong)Math.Min(CopyBlock, length - done), CopyLimit, ct).ConfigureAwait(false);
            if (status != StatusCode.Ok) throw new SftpException(status, status == StatusCode.Eof ? "The file got shorter while it was copied." : null);
        }
        return true;
    }, ct);

    public void SetAttributes(string path, string? mode, DateTime? lastWriteUtc, CancellationToken ct) => Run(path, async () =>
    {
        // Starts from the present ones: a time is sent together with the time of the last access.
        var a = await raw.LStat(path, ct).ConfigureAwait(false);
        if (mode != null) a.SetPermissions(Digits(mode));
        // What SFTP's 32 bits can hold.
        if (lastWriteUtc is { } t && t >= DateTime.UnixEpoch && t < DateTime.UnixEpoch.AddSeconds(uint.MaxValue)) a.LastWriteTimeUtc = t;
        raw.SetAttributes(path, a);
        return true;
    }, ct);

    /// <summary><c>rwxr-x---</c> as the number 750, as SSH.NET wants it; without the set-id and sticky bits.</summary>
    internal static short Digits(string mode)
    {
        int Digit(int i) => (mode[i] == 'r' ? 4 : 0) + (mode[i + 1] == 'w' ? 2 : 0) + (mode[i + 2] is 'x' or 's' or 't' ? 1 : 0);
        return (short)(Digit(0) * 100 + Digit(3) * 10 + Digit(6));
    }

    public void Rename(string from, string to, bool replace, CancellationToken ct) => Run(from, async () =>
    {
        if (!replace) await raw.Rename(from, to, ct).ConfigureAwait(false);
        else if (raw.CanReplace) raw.Replace(from, to);
        else
        {
            // A plain rename replaces nothing: the old file steps aside, and comes back when that was for nothing.
            var aside = SftpPath.Beside(to, "pcold");
            await raw.Rename(to, aside, ct).ConfigureAwait(false);
            try { await raw.Rename(from, to, CancellationToken.None).ConfigureAwait(false); }
            catch (SftpException)
            {
                await raw.Rename(aside, to, CancellationToken.None).ConfigureAwait(false);
                throw;
            }
            await raw.Remove(aside, CancellationToken.None).ConfigureAwait(false);
        }
        return true;
    }, ct);

    public void CreateFolder(string path, CancellationToken ct) => Run(path, () => raw.MakeFolder(path, ct), ct);

    public void DeleteFile(string path, CancellationToken ct) => Run(path, () => raw.Remove(path, ct), ct);

    public void DeleteFolder(string path, CancellationToken ct) => Run(path, () => raw.RemoveFolder(path, ct), ct);

    void Run(string path, Func<Task> call, CancellationToken ct) => Run(path, async () =>
    {
        await call().ConfigureAwait(false);
        return true;
    }, ct);

    // ----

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
            SftpException => new SftpRefusedException($"{host} refused {path}: {e.Message}", e),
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
