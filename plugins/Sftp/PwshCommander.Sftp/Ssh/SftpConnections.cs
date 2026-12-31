// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Runtime.ExceptionServices;
using PwshCommander.Sftp.Config;

namespace PwshCommander.Sftp.Ssh;

/// <summary>
/// The open connections of this process, one per host, shared by every runspace.
/// <list type="bullet">
/// <item>Callers that need a host at the same time wait for one connect.</item>
/// <item><see cref="Use"/> runs a call again on a new connection, once, when the open one turns out to be gone.</item>
/// <item>A failed connect is remembered for <see cref="FailureMemory"/>: one listing asks several times, and each would
/// wait for the timeout. <see cref="SignIn"/> (the user, who may answer questions) forgets it.</item>
/// <item>A connection nobody used for <see cref="IdleLimit"/> is closed; an open stream uses it.</item>
/// </list>
/// </summary>
internal sealed class SftpConnections : IDisposable
{
    public static readonly TimeSpan FailureMemory = TimeSpan.FromSeconds(5);
    public static readonly TimeSpan IdleLimit = TimeSpan.FromMinutes(5);
    static readonly TimeSpan SweepEvery = TimeSpan.FromSeconds(30);

    public delegate ISftpLink ConnectFunc(SftpHost host, ISignInPrompts? prompts, CancellationToken ct);

    static readonly Lazy<SftpConnections> shared = new(() =>
        new SftpConnections(new Connector(SftpHosts.Shared, Secrets.Shared).Connect, TimeProvider.System, SftpHosts.Shared.Remember));

    public static SftpConnections Shared => shared.Value;

    /// <summary>One host. <c>Connecting</c> is held while connecting; the other fields are guarded by the slot's lock.</summary>
    sealed class Slot
    {
        public readonly SemaphoreSlim Connecting = new(1, 1);
        public ISftpLink? Link;
        public int Users;
        public DateTimeOffset LastUse;
        public ExceptionDispatchInfo? Failure;
        public DateTimeOffset FailedAt;
    }

    readonly ConnectFunc connect;
    readonly TimeProvider clock;
    readonly Action<SftpHost>? connected;
    readonly Dictionary<string, Slot> slots = new(StringComparer.Ordinal);
    readonly ITimer sweeper;

    public SftpConnections(ConnectFunc connect, TimeProvider clock, Action<SftpHost>? connected = null)
    {
        this.connect = connect;
        this.clock = clock;
        this.connected = connected;
        sweeper = clock.CreateTimer(_ => Sweep(), null, SweepEvery, SweepEvery);
    }

    Slot SlotOf(SftpHost host)
    {
        lock (slots)
        {
            if (!slots.TryGetValue(host.Key, out var slot)) slots[host.Key] = slot = new Slot();
            return slot;
        }
    }

    public bool IsConnected(SftpHost host)
    {
        Slot? slot;
        lock (slots) slots.TryGetValue(host.Key, out slot);
        if (slot == null) return false;
        lock (slot) return slot.Link is { IsConnected: true };
    }

    public T Use<T>(SftpHost host, Func<ISftpLink, T> call, CancellationToken ct)
    {
        var slot = SlotOf(host);
        for (var again = false; ; again = true)
        {
            var link = Take(host, slot, ct);
            try { return call(link); }
            catch (SftpDroppedException) when (!again && !ct.IsCancellationRequested) { Drop(slot, link); }
            finally { Release(slot); }
        }
    }

    /// <summary>A stream that keeps its connection open until it is closed.</summary>
    public Stream OpenRead(SftpHost host, string path, CancellationToken ct)
    {
        var slot = SlotOf(host);
        return Use(host, link =>
        {
            var stream = link.OpenRead(path, ct);
            lock (slot) slot.Users++;
            return new HeldStream(stream, () => Release(slot), ct);
        }, ct);
    }

    /// <summary>Connects anew, asking the user what it needs; replaces the open connection once the new one stands.
    /// Returns the folder the server starts in.</summary>
    public string SignIn(SftpHost host, ISignInPrompts prompts, CancellationToken ct)
    {
        var slot = SlotOf(host);
        slot.Connecting.Wait(ct);
        try
        {
            var link = connect(host, prompts, ct);
            ISftpLink? old;
            lock (slot)
            {
                old = slot.Link;
                slot.Link = link;
                slot.Failure = null;
                slot.LastUse = clock.GetUtcNow();
            }
            old?.Dispose();
            connected?.Invoke(host);
            return link.Home;
        }
        finally { slot.Connecting.Release(); }
    }

    ISftpLink Take(SftpHost host, Slot slot, CancellationToken ct)
    {
        if (Open(slot) is { } open) return open;
        slot.Connecting.Wait(ct);
        try
        {
            if (Open(slot) is { } meanwhile) return meanwhile;
            lock (slot)
                if (slot.Failure != null && clock.GetUtcNow() - slot.FailedAt < FailureMemory) slot.Failure.Throw();
            ISftpLink link;
            try { link = connect(host, null, ct); }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                lock (slot)
                {
                    slot.Failure = ExceptionDispatchInfo.Capture(e);
                    slot.FailedAt = clock.GetUtcNow();
                }
                throw;
            }
            ISftpLink? gone;
            lock (slot)
            {
                gone = slot.Link;
                slot.Link = link;
                slot.Failure = null;
                slot.Users++;
                slot.LastUse = clock.GetUtcNow();
            }
            gone?.Dispose();
            connected?.Invoke(host);
            return link;
        }
        finally { slot.Connecting.Release(); }
    }

    ISftpLink? Open(Slot slot)
    {
        lock (slot)
        {
            if (slot.Link is not { IsConnected: true } link) return null;
            slot.Users++;
            return link;
        }
    }

    void Release(Slot slot)
    {
        lock (slot)
        {
            slot.Users--;
            slot.LastUse = clock.GetUtcNow();
        }
    }

    static void Drop(Slot slot, ISftpLink link)
    {
        lock (slot)
            if (ReferenceEquals(slot.Link, link)) slot.Link = null;
        link.Dispose();
    }

    void Sweep()
    {
        List<Slot> all;
        lock (slots) all = [.. slots.Values];
        foreach (var slot in all)
        {
            ISftpLink? idle;
            lock (slot)
            {
                if (slot.Link == null || slot.Users > 0 || clock.GetUtcNow() - slot.LastUse < IdleLimit) continue;
                idle = slot.Link;
                slot.Link = null;
            }
            idle.Dispose();
        }
    }

    public void Dispose()
    {
        sweeper.Dispose();
        List<Slot> all;
        lock (slots)
        {
            all = [.. slots.Values];
            slots.Clear();
        }
        foreach (var slot in all)
        {
            ISftpLink? link;
            lock (slot)
            {
                link = slot.Link;
                slot.Link = null;
            }
            link?.Dispose();
        }
    }

    /// <summary>Reads through to a remote stream, stops with the caller's token, and gives its connection back when closed.</summary>
    sealed class HeldStream(Stream inner, Action closed, CancellationToken ct) : Stream
    {
        int disposed;

        public override bool CanRead => inner.CanRead;
        public override bool CanSeek => inner.CanSeek;
        public override bool CanWrite => false;
        public override long Length => inner.Length;
        public override long Position { get => inner.Position; set => inner.Position = value; }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => inner.Seek(offset, origin);
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count)
        {
            ct.ThrowIfCancellationRequested();
            try { return inner.ReadAsync(buffer, offset, count, ct).GetAwaiter().GetResult(); }
            catch (Exception e) when (e is Renci.SshNet.Common.SshException or ObjectDisposedException or System.Net.Sockets.SocketException)
            {
                throw new SftpConnectException("The connection was closed while reading: " + e.Message, e);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && Interlocked.Exchange(ref disposed, 1) == 0)
            {
                try { inner.Dispose(); }
                catch (Exception e) when (e is Renci.SshNet.Common.SshException or ObjectDisposedException or System.Net.Sockets.SocketException or IOException) { }
                closed();
            }
            base.Dispose(disposing);
        }
    }
}
