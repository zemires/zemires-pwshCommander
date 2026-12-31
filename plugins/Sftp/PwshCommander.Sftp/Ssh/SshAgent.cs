// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Buffers.Binary;
using System.IO.Pipes;
using System.Security.Principal;
using Renci.SshNet;
using Renci.SshNet.Security;

namespace PwshCommander.Sftp.Ssh;

public sealed record AgentKey(byte[] Blob, string Comment);

/// <summary>
/// A client of the OpenSSH agent (draft-miller-ssh-agent): lists its keys and has it sign. One connection per request,
/// so an agent that restarts is no problem. The keys never leave the agent.
/// </summary>
public sealed class SshAgent(Func<TimeSpan, Stream> open)
{
    const string PipePrefix = @"\\.\pipe\";
    const string WindowsPipe = PipePrefix + "openssh-ssh-agent";
    const int MaxMessage = 256 * 1024;

    const byte Failure = 5;
    const byte RequestIdentities = 11;
    const byte Identities = 12;
    const byte SignRequest = 13;
    const byte SignResponse = 14;

    public const uint RsaSha256 = 2;
    public const uint RsaSha512 = 4;

    static readonly TimeSpan ListTimeout = TimeSpan.FromSeconds(5);
    /// <summary>An agent may ask the user before it signs (a security key's touch, a password manager).</summary>
    static readonly TimeSpan SignTimeout = TimeSpan.FromSeconds(60);

    /// <summary>The agent the settings name: <c>IdentityAgent</c>, then <c>SSH_AUTH_SOCK</c>, when it is a pipe, else
    /// Windows' own; null for <c>IdentityAgent none</c>.</summary>
    public static SshAgent? For(string? identityAgent)
    {
        if (identityAgent != null && identityAgent.Equals("none", StringComparison.OrdinalIgnoreCase)) return null;
        var environment = Environment.GetEnvironmentVariable("SSH_AUTH_SOCK");
        var pipe = identityAgent != null && !identityAgent.Equals("SSH_AUTH_SOCK", StringComparison.OrdinalIgnoreCase)
            ? PipeName(identityAgent) ?? PipeName(environment)
            : PipeName(environment);
        pipe ??= PipeName(WindowsPipe)!;
        return new SshAgent(timeout =>
        {
            var stream = new NamedPipeClientStream(".", pipe, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
            try { stream.Connect((int)Math.Min(timeout.TotalMilliseconds, 200)); }
            catch
            {
                stream.Dispose();
                throw;
            }
            return stream;
        });
    }

    static string? PipeName(string? path)
    {
        path = path?.Replace('/', '\\');
        return path != null && path.StartsWith(PipePrefix, StringComparison.OrdinalIgnoreCase) && path.Length > PipePrefix.Length
            ? path[PipePrefix.Length..] : null;
    }

    /// <summary>The agent's keys; none when no agent runs.</summary>
    public IReadOnlyList<AgentKey> List()
    {
        try
        {
            var reply = Request([RequestIdentities], ListTimeout);
            var r = new WireReader(reply);
            if (r.Byte() != Identities) return [];
            var keys = new List<AgentKey>();
            for (var n = r.UInt32(); n > 0; n--) keys.Add(new AgentKey(r.Bytes(), r.Text()));
            return keys;
        }
        catch (Exception e) when (e is IOException or TimeoutException or UnauthorizedAccessException or InvalidDataException or OperationCanceledException)
        {
            return [];
        }
    }

    /// <summary>The signature as SSH sends it (its type, then its bytes).</summary>
    public byte[] Sign(byte[] blob, byte[] data, uint flags)
    {
        var reply = Request(new WireWriter().Byte(SignRequest).Bytes(blob).Bytes(data).UInt32(flags).ToArray(), SignTimeout);
        var r = new WireReader(reply);
        if (r.Byte() is var type && type != SignResponse)
            throw new IOException(type == Failure ? "The SSH agent refused to sign with the key." : $"The SSH agent gave an unexpected reply ({type}).");
        return r.Bytes();
    }

    byte[] Request(byte[] message, TimeSpan timeout)
    {
        using var stream = open(timeout);
        using var limit = new CancellationTokenSource(timeout);
        var framed = new byte[4 + message.Length];
        BinaryPrimitives.WriteUInt32BigEndian(framed, (uint)message.Length);
        message.CopyTo(framed, 4);
        return Exchange().GetAwaiter().GetResult();

        async Task<byte[]> Exchange()
        {
            await stream.WriteAsync(framed, limit.Token).ConfigureAwait(false);
            await stream.FlushAsync(limit.Token).ConfigureAwait(false);
            var head = new byte[4];
            await stream.ReadExactlyAsync(head, limit.Token).ConfigureAwait(false);
            var length = BinaryPrimitives.ReadUInt32BigEndian(head);
            if (length is 0 or > MaxMessage) throw new InvalidDataException("The SSH agent's reply has no valid length.");
            var reply = new byte[length];
            await stream.ReadExactlyAsync(reply, limit.Token).ConfigureAwait(false);
            return reply;
        }
    }
}

/// <summary>A key of the agent for SSH.NET: signing is asked of the agent.</summary>
internal sealed class AgentKeySource : IPrivateKeySource
{
    public AgentKeySource(SshAgent agent, AgentKey key)
    {
        var type = PublicKeys.Type(key.Blob);
        // Never ssh-rsa itself: that is SHA-1.
        HostKeyAlgorithms = type switch
        {
            "ssh-rsa" => [new Algorithm("rsa-sha2-512", agent, key.Blob, SshAgent.RsaSha512), new Algorithm("rsa-sha2-256", agent, key.Blob, SshAgent.RsaSha256)],
            "ssh-rsa-cert-v01@openssh.com" =>
            [
                new Algorithm("rsa-sha2-512-cert-v01@openssh.com", agent, key.Blob, SshAgent.RsaSha512),
                new Algorithm("rsa-sha2-256-cert-v01@openssh.com", agent, key.Blob, SshAgent.RsaSha256),
            ],
            _ => [new Algorithm(type, agent, key.Blob, 0)],
        };
    }

    public IReadOnlyCollection<HostAlgorithm> HostKeyAlgorithms { get; }

    sealed class Algorithm(string name, SshAgent agent, byte[] blob, uint flags) : HostAlgorithm(name)
    {
        public override byte[] Data => blob;

        public override byte[] Sign(byte[] data) => agent.Sign(blob, data, flags);

        public override bool VerifySignature(byte[] data, byte[] signature) => throw new NotSupportedException();
    }
}
