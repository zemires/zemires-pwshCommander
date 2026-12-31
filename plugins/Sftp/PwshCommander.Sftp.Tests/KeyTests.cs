// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Buffers.Binary;
using System.IO.Pipes;
using PwshCommander.Sftp.Config;
using PwshCommander.Sftp.Ssh;
using Xunit;

namespace PwshCommander.Sftp.Tests;

public sealed class KnownHostsTests : IDisposable
{
    static readonly byte[] Ed1 = Keys.Public("ssh-ed25519", 1), Ed2 = Keys.Public("ssh-ed25519", 2), Rsa = Keys.Public("ssh-rsa", 3);

    readonly TempDir ssh = new();

    public void Dispose() => ssh.Dispose();

    KnownHosts With(params string[] lines) => new([ssh.File("known_hosts", string.Join('\n', lines))]);

    [Fact]
    public void Knows_unknown_and_changed()
    {
        var k = With("# mine", Keys.Line("web01,10.0.0.1", Ed1));
        Assert.Equal(HostKeyStatus.Known, k.Check("web01", 22, Ed1).Status);
        Assert.Equal(HostKeyStatus.Known, k.Check("10.0.0.1", 22, Ed1).Status);
        Assert.Equal(HostKeyStatus.Unknown, k.Check("web02", 22, Ed1).Status);
        var changed = k.Check("web01", 22, Ed2);
        Assert.Equal((HostKeyStatus.Changed, 2), (changed.Status, changed.Line));
        // Another type is unknown, not changed.
        Assert.Equal(HostKeyStatus.Unknown, k.Check("web01", 22, Rsa).Status);
    }

    [Fact]
    public void Ports()
    {
        var k = With(Keys.Line("[web01]:2222", Ed1), Keys.Line("db", Ed1));
        Assert.Equal(HostKeyStatus.Known, k.Check("web01", 2222, Ed1).Status);
        Assert.Equal(HostKeyStatus.Changed, k.Check("web01", 2222, Ed2).Status);
        Assert.Equal(HostKeyStatus.Unknown, k.Check("web01", 22, Ed1).Status);
        // A plain name counts on another port as a match, never as a change.
        Assert.Equal(HostKeyStatus.Known, k.Check("db", 2222, Ed1).Status);
        Assert.Equal(HostKeyStatus.Unknown, k.Check("db", 2222, Ed2).Status);
    }

    [Fact]
    public void Revoked_wins()
    {
        var k = With(Keys.Line("web01", Ed1), "@revoked " + Keys.Line("*", Ed1), "@cert-authority " + Keys.Line("*", Ed2));
        Assert.Equal(HostKeyStatus.Revoked, k.Check("web01", 22, Ed1).Status);
        Assert.Equal(HostKeyStatus.Revoked, k.Check("web01", 2222, Ed1).Status);
        Assert.Equal(HostKeyStatus.Unknown, k.Check("web02", 22, Ed2).Status);
    }

    [Fact]
    public void Wildcards_and_negation()
    {
        var k = With(Keys.Line("*.lan,!bad.lan", Ed1));
        Assert.Equal(HostKeyStatus.Known, k.Check("a.lan", 22, Ed1).Status);
        Assert.Equal(HostKeyStatus.Unknown, k.Check("bad.lan", 22, Ed1).Status);
    }

    [Theory]
    [InlineData(false, 22)]
    [InlineData(true, 22)]
    [InlineData(true, 2222)]
    public void Appends_on_a_line_of_its_own(bool hashed, int port)
    {
        var k = With(Keys.Line("old", Ed2));
        var file = k.Append("web01", port, Ed1, hashed);
        Assert.Equal(HostKeyStatus.Known, k.Check("web01", port, Ed1).Status);
        Assert.Equal(HostKeyStatus.Changed, k.Check("web01", port, Ed2).Status);
        Assert.Equal(HostKeyStatus.Known, k.Check("old", 22, Ed2).Status);
        Assert.Equal(!hashed, File.ReadAllText(file!).Contains("web01"));
    }

    [Fact]
    public void Creates_the_file_and_its_folder()
    {
        var k = new KnownHosts([Path.Combine(ssh.Path, "new", "known_hosts")]);
        k.Append("web01", 22, Ed1, false);
        Assert.Equal(HostKeyStatus.Known, k.Check("web01", 22, Ed1).Status);
        Assert.Null(new KnownHosts([]).Append("web01", 22, Ed1, false));
    }

    [Fact]
    public void KnownTypes()
    {
        var k = With(Keys.Line("web01", Rsa), Keys.Line("web01", Ed1), Keys.Line("[web01]:2222", Ed1));
        Assert.Equal(["ssh-rsa", "ssh-ed25519"], k.KnownTypes("web01", 22));
        Assert.Equal(["ssh-ed25519"], k.KnownTypes("web01", 2222));
        Assert.Empty(k.KnownTypes("web02", 22));
    }

    [Fact]
    public void A_file_that_cannot_be_read_stops_the_check()
    {
        var k = With(Keys.Line("web01", Ed1));
        using var held = new FileStream(Path.Combine(ssh.Path, "known_hosts"), FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        Assert.Throws<SftpConnectException>(() => k.Check("web01", 22, Ed1));
    }

    [Fact]
    public void Broken_lines_are_skipped() =>
        Assert.Equal(HostKeyStatus.Known, With("web01", "web01 ssh-ed25519 %%%", "|1|x|y ssh-ed25519 AAAA", Keys.Line("web01", Ed1)).Check("web01", 22, Ed1).Status);
}

public sealed class KeyFileTests : IDisposable
{
    static readonly byte[] Pub = Keys.Public("ssh-ed25519", 7);

    readonly TempDir ssh = new();

    public void Dispose() => ssh.Dispose();

    [Theory]
    [InlineData("none", false)]
    [InlineData("aes256-ctr", true)]
    public void Reads_the_public_part_of_openssh_keys(string cipher, bool encrypted)
    {
        var k = KeyFile.Inspect(ssh.File("id", Keys.OpenSsh(Pub, cipher)))!;
        Assert.Equal(Pub, k.Blob);
        Assert.Equal((encrypted, false), (k.Encrypted, k.PublicOnly));
    }

    [Fact]
    public void A_public_key_selects_one_of_the_agent()
    {
        ssh.File("a.pub", Keys.Line("", Pub).Trim() + " me@pc");
        var byPrivateName = KeyFile.Inspect(Path.Combine(ssh.Path, "a"))!;
        var byItself = KeyFile.Inspect(Path.Combine(ssh.Path, "a.pub"))!;
        Assert.True(byPrivateName.PublicOnly && byItself.PublicOnly);
        Assert.Equal(Pub, byPrivateName.Blob);
        Assert.Equal(Pub, byItself.Blob);
    }

    [Theory]
    [InlineData("-----BEGIN RSA PRIVATE KEY-----\nMII=\n", false)]
    [InlineData("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nMII=\n", true)]
    [InlineData("-----BEGIN ENCRYPTED PRIVATE KEY-----\nMII=\n", true)]
    [InlineData("PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n", false)]
    [InlineData("PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: aes256-cbc\n", true)]
    public void Other_formats(string text, bool encrypted) => Assert.Equal(encrypted, KeyFile.Inspect(ssh.File("k", text))!.Encrypted);

    [Fact]
    public void What_is_no_key_is_none()
    {
        Assert.Null(KeyFile.Inspect(Path.Combine(ssh.Path, "absent")));
        Assert.Null(KeyFile.Inspect(ssh.File("notes", "hello world")));
        Assert.Null(KeyFile.Inspect(ssh.File("cut", "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n"))!.Blob);
    }
}

public class AgentTests
{
    static readonly byte[] Ed = Keys.Public("ssh-ed25519", 1), Rsa = Keys.Public("ssh-rsa", 2);

    /// <summary>An agent that answers each message with what <paramref name="answer"/> says.</summary>
    static SshAgent Agent(Func<byte[], byte[]> answer) => new(timeout =>
    {
        var name = "pcsftp-test-" + Guid.NewGuid().ToString("N");
        var server = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        _ = Task.Run(async () =>
        {
            await using (server)
            {
                await server.WaitForConnectionAsync();
                var head = new byte[4];
                await server.ReadExactlyAsync(head);
                var message = new byte[BinaryPrimitives.ReadUInt32BigEndian(head)];
                await server.ReadExactlyAsync(message);
                await server.WriteAsync(new WireWriter().Bytes(answer(message)).ToArray());
                server.WaitForPipeDrain();
            }
        });
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        client.Connect(timeout);
        return client;
    });

    [Fact]
    public void Lists_keys()
    {
        var agent = Agent(m => m is [11] ? new WireWriter().Byte(12).UInt32(2).Bytes(Ed).Text("one").Bytes(Rsa).Text("two").ToArray() : [5]);
        var keys = agent.List();
        Assert.Equal(["one", "two"], keys.Select(k => k.Comment));
        Assert.Equal(Ed, keys[0].Blob);
    }

    [Fact]
    public void No_agent_or_a_broken_one_has_no_keys()
    {
        Assert.Empty(new SshAgent(_ => throw new TimeoutException()).List());
        Assert.Empty(Agent(_ => [5]).List());
        Assert.Empty(Agent(_ => [12, 0, 0, 0, 9]).List());
    }

    [Fact]
    public void Signs_rsa_with_sha2_only()
    {
        var asked = new List<uint>();
        var agent = Agent(m =>
        {
            var r = new WireReader(m);
            Assert.Equal(13, r.Byte());
            Assert.Equal(Rsa, r.Bytes());
            Assert.Equal("data"u8.ToArray(), r.Bytes());
            lock (asked) asked.Add(r.UInt32());
            return new WireWriter().Byte(14).Bytes([1, 2, 3]).ToArray();
        });
        var algorithms = new AgentKeySource(agent, new AgentKey(Rsa, "")).HostKeyAlgorithms;
        Assert.Equal(["rsa-sha2-512", "rsa-sha2-256"], algorithms.Select(a => a.Name));
        foreach (var a in algorithms) Assert.Equal([1, 2, 3], a.Sign("data"u8.ToArray()));
        Assert.Equal([4u, 2u], asked);
    }

    [Fact]
    public void A_refusal_is_an_error() => Assert.Throws<IOException>(() => Agent(_ => [5]).Sign(Ed, [1], 0));

    [Fact]
    public void None_means_no_agent() => Assert.Null(SshAgent.For("none"));
}

public class SecretsTests
{
    readonly FakeVault vault = new();

    [Fact]
    public void A_refused_password_is_not_given_out_again()
    {
        var secrets = new Secrets(vault);
        var host = Hosts.Make();
        secrets.Save(host, "old");
        Assert.Equal("old", secrets.Password(host));
        secrets.Refused(host, "old");
        Assert.Null(secrets.Password(host));
        secrets.Accepted(host, "new");
        Assert.Equal("new", secrets.Password(host));
    }

    [Fact]
    public void Saved_under_the_account_and_removed()
    {
        var secrets = new Secrets(vault);
        var host = Hosts.Make();
        secrets.Save(host, "pw");
        Assert.Equal("pwshCommander:sftp:me@web01:22", Assert.Single(vault.Entries.Keys));
        Assert.True(secrets.IsSaved(host, "pw"));
        Assert.True(secrets.Remove(host));
        Assert.False(secrets.Remove(host));
        Assert.Null(secrets.Password(host));
    }

    [Fact]
    public void Another_port_is_another_account()
    {
        var secrets = new Secrets(vault);
        secrets.Save(Hosts.Make(), "pw");
        Assert.Null(secrets.Password(Hosts.Make() with { Port = 2222 }));
    }
}
