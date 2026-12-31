// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Reflection;
using System.Text;
using Renci.SshNet;
using Renci.SshNet.Sftp;

namespace PwshCommander.Sftp.Ssh;

/// <summary>
/// Requests of an <see cref="SftpClient"/>'s session with the path as given. The client's own methods resolve a path first
/// (SSH_FXP_REALPATH, which follows links): deleting or renaming a link through them would hit <b>its target</b>. SSH.NET
/// offers no public way around that, nor extended requests, so this binds to its internal session. The version is pinned;
/// RawSftpTests checks the binding, so that an update which breaks it fails there.
/// </summary>
internal sealed class RawSftp
{
    const BindingFlags Members = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    const string CopyDataName = "copy-data";
    const string PosixRenameName = "posix-rename@openssh.com";
    const byte Extended = 200;

    static readonly Assembly Library = typeof(SftpClient).Assembly;
    static readonly PropertyInfo Session = Need(typeof(SftpClient).GetProperty("SftpSession", Members));
    static readonly Type SessionType = Need(Library.GetType("Renci.SshNet.Sftp.SftpSession"));
    static readonly PropertyInfo Status = Need(Library.GetType("Renci.SshNet.Sftp.Responses.SftpStatusResponse")?.GetProperty("StatusCode", Members));
    static readonly PropertyInfo NextId = Need(SessionType.GetProperty("NextRequestId", Members));
    static readonly FieldInfo Requests = Need(SessionType.GetField("_requests", Members));
    static readonly FieldInfo Extensions = Need(SessionType.GetField("_supportedExtensions", Members));
    /// <summary>Any request whose answer is a status: it stands for ours in the session's list of open requests.</summary>
    static readonly ConstructorInfo StatusRequest = Need(Library.GetType("Renci.SshNet.Sftp.Requests.PosixRenameRequest")?.GetConstructors(Members).SingleOrDefault());

    static T Need<T>(T? member) where T : class => member ?? throw new MissingMemberException("This version of SSH.NET is not the one the SFTP plugin was made for.");

    readonly object session;
    readonly Func<string, CancellationToken, Task<SftpFileAttributes>> lstat;
    readonly Func<string, CancellationToken, Task> remove, rmdir, mkdir;
    readonly Func<string, string, CancellationToken, Task> rename;
    readonly Action<string, string> posixRename;
    readonly Action<string, SftpFileAttributes> setstat;
    readonly Action<byte[]> send;
    readonly Func<TaskCompletionSource<StatusCode>, int, CancellationToken, Task<StatusCode>> wait;

    /// <param name="client">Connected.</param>
    public RawSftp(SftpClient client) : this(Session.GetValue(client) ?? throw new Renci.SshNet.Common.SshConnectionException("Client not connected.")) { }

    internal RawSftp(object session)
    {
        this.session = session;
        lstat = Bind<Func<string, CancellationToken, Task<SftpFileAttributes>>>("RequestLStatAsync");
        remove = Bind<Func<string, CancellationToken, Task>>("RequestRemoveAsync");
        rmdir = Bind<Func<string, CancellationToken, Task>>("RequestRmDirAsync");
        mkdir = Bind<Func<string, CancellationToken, Task>>("RequestMkDirAsync");
        rename = Bind<Func<string, string, CancellationToken, Task>>("RequestRenameAsync");
        posixRename = Bind<Action<string, string>>("RequestPosixRename");
        setstat = Bind<Action<string, SftpFileAttributes>>("RequestSetStat");
        send = Bind<Action<byte[]>>("SendData");
        var generic = Need(SessionType.GetMethods(Members).SingleOrDefault(m => m is { Name: "WaitOnHandleAsync", IsGenericMethodDefinition: true }));
        wait = generic.MakeGenericMethod(typeof(StatusCode)).CreateDelegate<Func<TaskCompletionSource<StatusCode>, int, CancellationToken, Task<StatusCode>>>(session);
    }

    T Bind<T>(string method) where T : Delegate
    {
        var parameters = typeof(T).GetMethod("Invoke")!.GetParameters().Select(p => p.ParameterType).ToArray();
        return Need(SessionType.GetMethod(method, Members, parameters)).CreateDelegate<T>(session);
    }

    /// <summary>The attributes of the item itself: of a link, not of its target.</summary>
    public Task<SftpFileAttributes> LStat(string path, CancellationToken ct) => lstat(path, ct);

    public Task Remove(string path, CancellationToken ct) => remove(path, ct);

    public Task RemoveFolder(string path, CancellationToken ct) => rmdir(path, ct);

    public Task MakeFolder(string path, CancellationToken ct) => mkdir(path, ct);

    /// <summary>Fails when there is something at the new path.</summary>
    public Task Rename(string from, string to, CancellationToken ct) => rename(from, to, ct);

    public bool CanReplace => Offers(PosixRenameName);

    /// <summary>Renames over what is at the new path, in one step.</summary>
    public void Replace(string from, string to) => posixRename(from, to);

    /// <summary>Sends what was changed in <paramref name="attributes"/>.</summary>
    public void SetAttributes(string path, SftpFileAttributes attributes) => setstat(path, attributes);

    public bool CanCopyData => Offers(CopyDataName);

    bool Offers(string extension) => Extensions.GetValue(session) is IDictionary<string, string> offered && offered.ContainsKey(extension);

    /// <summary>Has the server copy bytes from one open file to another (OpenSSH 9.0's copy-data).</summary>
    public async Task<StatusCode> CopyData(byte[] from, byte[] to, ulong offset, ulong length, TimeSpan timeout, CancellationToken ct)
    {
        var id = (uint)NextId.GetValue(session)!;
        var answer = new TaskCompletionSource<StatusCode>(TaskCreationOptions.RunContinuationsAsynchronously);
        Action<object> done = response => answer.TrySetResult((StatusCode)Status.GetValue(response)!);
        var request = StatusRequest.Invoke([3u, id, "", "", Encoding.UTF8, done]);
        var requests = (IDictionary)Requests.GetValue(session)!;
        lock (requests) requests.Add(id, request);
        var message = new WireWriter().Byte(Extended).UInt32(id).Text(CopyDataName).Bytes(from).UInt64(offset).UInt64(length).Bytes(to).UInt64(offset);
        send(new WireWriter().Bytes(message.ToArray()).ToArray());
        return await wait(answer, (int)timeout.TotalMilliseconds, ct).ConfigureAwait(false);
    }
}
