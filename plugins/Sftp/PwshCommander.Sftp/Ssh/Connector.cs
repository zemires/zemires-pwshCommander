// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net.Sockets;
using System.Text.RegularExpressions;
using PwshCommander.Sftp.Config;
using Renci.SshNet;
using Renci.SshNet.Common;

namespace PwshCommander.Sftp.Ssh;

/// <summary>What <c>Connect-SftpHost</c> asks the user. Null is "no answer": the sign-in then stops.</summary>
internal interface ISignInPrompts
{
    bool TrustHost(string host, string keyType, string fingerprint, bool otherTypesKnown);
    string? Passphrase(string keyFile);
    string? Password(string account);
    /// <summary>The server's own question (keyboard-interactive).</summary>
    string? Answer(string instruction, string question, bool echo);
    bool SavePassword(string account);
    void Say(string message);
}

/// <summary>
/// Signs in to hosts. Every SSH.NET client is made here (<see cref="Open"/>), with the check of the host's key: SSH.NET
/// itself trusts any. Without prompts nothing is asked: what needs the user is a <see cref="SftpSignInException"/> that
/// names <c>Connect-SftpHost</c>.
/// </summary>
internal sealed partial class Connector(SftpHosts hosts, Secrets secrets)
{
    static readonly TimeSpan ConnectTimeout = TimeSpan.FromSeconds(15);
    /// <summary>With live questions: SSH.NET's timeout also runs while the user types.</summary>
    static readonly TimeSpan PromptTimeout = TimeSpan.FromMinutes(3);
    static readonly TimeSpan OperationTimeout = TimeSpan.FromSeconds(60);
    const int Tries = 3;

    /// <summary>Where a client connects to: the host itself, or a loopback port a jump host forwards to it.</summary>
    sealed record Way(string Address, int Port, IReadOnlyList<IDisposable> Below);

    /// <summary>The server refused the sign-in; <paramref name="Allowed"/>: the methods it takes.</summary>
    sealed class RefusedException(IReadOnlyCollection<string> allowed, IReadOnlyList<KeyFile> locked, Exception inner) : Exception(inner.Message, inner)
    {
        public IReadOnlyCollection<string> Allowed => allowed;
        public IReadOnlyList<KeyFile> Locked => locked;
    }

    sealed class UnknownKeyException(byte[] key, bool otherTypesKnown) : Exception
    {
        public byte[] Key => key;
        public bool OtherTypesKnown => otherTypesKnown;
    }

    public ISftpLink Connect(SftpHost host, ISignInPrompts? prompts, CancellationToken ct)
    {
        var way = Through(host, prompts, ct);
        try
        {
            var client = SignIn(host, way, host.Folder, info => new SftpClient(info) { OperationTimeout = OperationTimeout }, prompts, ct);
            return new SshNetLink(client, host.Folder, way.Below);
        }
        catch
        {
            SshNetLink.Close(way.Below);
            throw;
        }
    }

    Way Through(SftpHost host, ISignInPrompts? prompts, CancellationToken ct)
    {
        if (host.Settings.ProxyJump is not { } jumpName)
            return host.Settings.ProxyCommand == null ? new Way(host.HostName, host.Port, [])
                : throw new SftpConnectException($"{host.Folder} has a ProxyCommand in ~/.ssh/config, which the SFTP: drive does not support yet.");
        if (jumpName.StartsWith("ssh://", StringComparison.OrdinalIgnoreCase)) jumpName = jumpName[6..].TrimEnd('/');
        var jump = jumpName.Contains(',') ? null : hosts.Named(jumpName);
        if (jump == null || jump.Settings.ProxyJump != null || jump.Settings.ProxyCommand != null)
            throw new SftpConnectException($"{host.Folder} is reached through {jumpName}: more than one jump host, or one with a proxy of its own, is not supported yet.");
        var client = SignIn(jump, new Way(jump.HostName, jump.Port, []), host.Folder, info => new SshClient(info), prompts, ct);
        try
        {
            // Only this PC can use the port, and it leads to nothing but the host's SSH server.
            var port = new ForwardedPortLocal("127.0.0.1", 0, host.HostName, (uint)host.Port);
            client.AddForwardedPort(port);
            port.Start();
            return new Way("127.0.0.1", (int)port.BoundPort, [port, client]);
        }
        catch (Exception e) when (e is SshException or SocketException)
        {
            SshNetLink.Close([client]);
            throw new SftpConnectException($"{jump.Folder} does not forward to {host.HostName}:{host.Port}: {e.Message}", e);
        }
    }

    // ---- signing in

    /// <param name="target">The folder the user connects to: what <c>Connect-SftpHost</c> takes, also for a jump host.</param>
    T SignIn<T>(SftpHost host, Way way, string target, Func<ConnectionInfo, T> create, ISignInPrompts? prompts, CancellationToken ct) where T : BaseClient
    {
        byte[]? trusted = null;
        T Try(string? password, Questions? live)
        {
            while (true)
            {
                try { return Open(host, way, create, password, live, trusted, ct); }
                catch (UnknownKeyException e)
                {
                    if (prompts == null)
                        throw new SftpSignInException($"The host key of {host.Folder} is not known yet: {Command(target)}");
                    if (!prompts.TrustHost(host.KeyName, PublicKeys.Type(e.Key), PublicKeys.Fingerprint(e.Key), e.OtherTypesKnown))
                        throw new SftpSignInException($"Not connected: the host key of {host.Folder} was not accepted.");
                    trusted = e.Key;
                    if (KnownHosts.For(host).Append(host.KeyName, host.Port, e.Key, host.Settings.HashKnownHosts) is { } file)
                        prompts.Say($"Added {host.KeyName} to {file}.");
                }
            }
        }

        RefusedException refused;
        try { return Try(secrets.Password(host), null); }
        catch (RefusedException e) { refused = e; }

        if (prompts == null) throw new SftpSignInException($"{Reason(host, refused)}: {Command(target)}", refused.InnerException);

        if (refused.Allowed.Contains("publickey") && Unlock(refused.Locked, prompts))
        {
            try { return Try(null, null); }
            catch (RefusedException e) { refused = e; }
        }
        var typed = refused.Allowed.Contains("password");
        if (!typed && !refused.Allowed.Contains("keyboard-interactive")) throw new SftpSignInException(Reason(host, refused) + ".", refused.InnerException);
        for (var i = 1; ; i++)
        {
            var password = typed ? prompts.Password($"{host.User}@{host.KeyName}") : null;
            if (typed && string.IsNullOrEmpty(password)) throw new SftpSignInException($"Not connected to {host.Folder}: no password.");
            var live = new Questions(prompts);
            try
            {
                var client = Try(password, live);
                Keep(host, password ?? live.OnlyPassword, prompts);
                return client;
            }
            catch (RefusedException) when (i < Tries && !live.Stopped) { prompts.Say("Permission denied, please try again."); }
            catch (RefusedException e) { throw new SftpSignInException(Reason(host, e) + ".", e.InnerException); }
        }
    }

    static string Command(string target) => $"run Connect-SftpHost {Quote(target)}, then Ctrl+R.";

    static string Quote(string s) => Plain().IsMatch(s) ? s : Bridge.Engine.Quote(s);

    // A "#" inside a word is no comment, and "@" only matters at a word's start.
    [GeneratedRegex(@"^[A-Za-z0-9_][A-Za-z0-9_.@#-]*$")]
    private static partial Regex Plain();

    static string Reason(SftpHost host, RefusedException e)
    {
        var who = $"{host.User}@{host.KeyName}";
        if (e.Locked.Count > 0 && e.Allowed.Contains("publickey")) return $"The key {e.Locked[0].Path} for {who} needs its passphrase";
        var how = e.Allowed.Count == 0 ? "" : $" ({string.Join(", ", e.Allowed)})";
        return $"{who} did not accept the sign-in{how}";
    }

    bool Unlock(IReadOnlyList<KeyFile> locked, ISignInPrompts prompts)
    {
        var any = false;
        foreach (var file in locked)
        {
            for (var i = 0; i < Tries; i++)
            {
                var passphrase = prompts.Passphrase(file.Path);
                if (string.IsNullOrEmpty(passphrase)) break;
                try
                {
                    secrets.Unlocked(file.Path, new PrivateKeyFile(file.Path, passphrase));
                    any = true;
                    break;
                }
                // A wrong passphrase shows as garbage in several ways.
                catch (Exception e) when (e is SshException or System.Security.Cryptography.CryptographicException or InvalidOperationException or ArgumentException or FormatException or NotSupportedException)
                {
                    prompts.Say(e is NotSupportedException ? e.Message : "The passphrase does not open the key.");
                }
            }
        }
        return any;
    }

    void Keep(SftpHost host, string? password, ISignInPrompts prompts)
    {
        if (password == null) return;
        secrets.Accepted(host, password);
        if (secrets.IsSaved(host, password) || !prompts.SavePassword($"{host.User}@{host.KeyName}")) return;
        try { secrets.Save(host, password); }
        catch (Exception e) when (e is IOException or ArgumentException) { prompts.Say(e.Message); }
    }

    /// <summary>Passes the server's questions on, and notes a password typed as the only answer: a server that asks for
    /// it over keyboard-interactive can then be reconnected without asking.</summary>
    sealed class Questions(ISignInPrompts prompts)
    {
        int answers;
        string? password;

        /// <summary>The user gave no answer.</summary>
        public bool Stopped { get; private set; }

        public string? OnlyPassword => answers == 1 ? password : null;

        public string? Answer(string instruction, string question, bool echo)
        {
            var answer = prompts.Answer(instruction, question, echo);
            answers++;
            password = IsPassword(question, echo) ? answer : null;
            Stopped |= answer == null;
            return answer;
        }
    }

    static bool IsPassword(string question, bool echo) => !echo && question.Contains("password", StringComparison.OrdinalIgnoreCase)
        && !question.Contains("one-time", StringComparison.OrdinalIgnoreCase) && !question.Contains("new password", StringComparison.OrdinalIgnoreCase);

    // ---- one connection

    T Open<T>(SftpHost host, Way way, Func<ConnectionInfo, T> create, string? password, Questions? live, byte[]? trusted, CancellationToken ct) where T : BaseClient
    {
        ct.ThrowIfCancellationRequested();
        var (keys, locked) = Keys(host);
        var methods = new List<AuthenticationMethod>();
        if (keys.Count > 0) methods.Add(new PrivateKeyAuthenticationMethod(host.User, [.. keys]));
        var byPassword = password == null ? null : new PasswordAuthenticationMethod(host.User, password);
        if (byPassword != null) methods.Add(byPassword);
        var sent = false;
        if (password != null || live != null)
        {
            var interactive = new KeyboardInteractiveAuthenticationMethod(host.User);
            interactive.AuthenticationPrompt += (_, e) =>
            {
                foreach (var p in e.Prompts)
                {
                    // Not again when the "password" method just had it refused.
                    var refusedBefore = byPassword?.AllowedAuthentications?.Contains("password") == true;
                    if (password != null && !sent && !refusedBefore && IsPassword(p.Request, p.IsEchoed))
                    {
                        sent = true;
                        p.Response = password;
                    }
                    else p.Response = refusedBefore ? null : live?.Answer(e.Instruction, p.Request, p.IsEchoed);
                    // Without an answer SSH.NET gives up on the connection.
                    if (p.Response == null) return;
                }
            };
            methods.Add(interactive);
        }
        // SSH.NET wants one; the server answers with the methods it takes.
        if (methods.Count == 0) methods.Add(new NoneAuthenticationMethod(host.User));

        var info = new ConnectionInfo(way.Address, way.Port, host.User, [.. methods]) { Timeout = live == null ? ConnectTimeout : PromptTimeout };
        var known = KnownHosts.For(host);
        PreferKnown(info, known.KnownTypes(host.KeyName, host.Port));

        Exception? rejected = null;
        var client = create(info);
        client.KeepAliveInterval = TimeSpan.FromSeconds(host.Settings.ServerAliveInterval is { } s and > 0 ? s : 30);
        client.HostKeyReceived += (_, e) =>
        {
            e.CanTrust = false;
            try
            {
                rejected = Reject(host, known, e.HostKey, trusted);
                e.CanTrust = rejected == null;
            }
            catch (Exception ex) { rejected = ex; }
        };
        using var stop = ct.Register(() => SshNetLink.Close([client]));
        try
        {
            client.Connect();
            ct.ThrowIfCancellationRequested();
            return client;
        }
        catch (Exception e)
        {
            SshNetLink.Close([client]);
            if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
            if (rejected != null) throw rejected;
            var allowed = Allowed(methods, e);
            if (password != null && (sent || byPassword?.AllowedAuthentications?.Contains("password") == true)) secrets.Refused(host, password);
            throw e switch
            {
                SshAuthenticationException => new RefusedException(allowed, locked, e),
                SshConnectionException when e.Message.Contains("Too many authentication failures", StringComparison.OrdinalIgnoreCase) =>
                    new SftpConnectException($"{host.Folder} refused the sign-in after too many keys: name the right one with IdentityFile and IdentitiesOnly yes in ~/.ssh/config.", e),
                SocketException or SshOperationTimeoutException or SshConnectionException or ProxyException =>
                    new SftpConnectException($"Cannot connect to {host.Folder} ({host.HostName}:{host.Port}): {e.Message}", e),
                SshException or IOException => new SftpConnectException($"Cannot connect to {host.Folder}: {e.Message}", e),
                _ => e,
            };
        }
        finally
        {
            foreach (var m in methods) m.Dispose();
        }
    }

    static IReadOnlyCollection<string> Allowed(IEnumerable<AuthenticationMethod> methods, Exception e)
    {
        var allowed = methods.SelectMany(m => m.AllowedAuthentications ?? []).ToHashSet(StringComparer.Ordinal);
        // No method matched, so none was told: "No suitable authentication method found … (publickey,password)."
        if (allowed.Count == 0 && MethodList().Match(e.Message) is { Success: true } m)
            allowed.UnionWith(m.Groups[1].Value.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries));
        return allowed;
    }

    [GeneratedRegex(@"\(([a-z0-9@.,\s-]+)\)\.?$")]
    private static partial Regex MethodList();

    /// <summary>Why a host's key is not accepted; null when it is.</summary>
    static Exception? Reject(SftpHost host, KnownHosts known, byte[] key, byte[]? trusted)
    {
        var check = known.Check(host.KeyName, host.Port, key);
        var name = host.Port == 22 ? host.KeyName : $"[{host.KeyName}]:{host.Port}";
        return check.Status switch
        {
            HostKeyStatus.Known => null,
            HostKeyStatus.Unknown when trusted != null && trusted.AsSpan().SequenceEqual(key) => null,
            HostKeyStatus.Unknown => new UnknownKeyException(key, known.KnownTypes(host.KeyName, host.Port).Count > 0),
            HostKeyStatus.Revoked => new SftpHostKeyException($"The host key of {name} is marked as revoked in {check.File}:{check.Line}. Not connected."),
            _ => new SftpHostKeyException(
                $"REMOTE HOST IDENTIFICATION HAS CHANGED for {name}: someone could be eavesdropping, or the host key was replaced. " +
                $"It now sends {PublicKeys.Type(key)} {PublicKeys.Fingerprint(key)}; {check.File}:{check.Line} has another key. Not connected. " +
                $"If the change is expected, remove the old key: ssh-keygen -R {Bridge.Engine.Quote(name)}"),
        };
    }

    /// <summary>Asks for the key types known for the host first, and never for host certificates: @cert-authority lines are
    /// not read.</summary>
    static void PreferKnown(ConnectionInfo info, IReadOnlyList<string> types)
    {
        var all = info.HostKeyAlgorithms.ToList();
        info.HostKeyAlgorithms.Clear();
        foreach (var a in all.Where(a => !a.Key.Contains("-cert-", StringComparison.Ordinal)).OrderBy(a => types.Contains(KeyType(a.Key)) ? 0 : 1))
            info.HostKeyAlgorithms.Add(a.Key, a.Value);

        static string KeyType(string algorithm) => algorithm.StartsWith("rsa-sha2-", StringComparison.Ordinal) ? "ssh-rsa" : algorithm;
    }

    /// <summary>The keys to offer, in OpenSSH's order: the agent's that an IdentityFile names, its others, then files.
    /// Locked: encrypted files the agent does not hold and nobody unlocked.</summary>
    (List<IPrivateKeySource> Keys, List<KeyFile> Locked) Keys(SftpHost host)
    {
        var files = KeyFile.For(host);
        var agent = SshAgent.For(host.Settings.IdentityAgent);
        var held = agent?.List() ?? [];
        int Rank(AgentKey k)
        {
            for (var i = 0; i < files.Count; i++)
                if (files[i].Blob is { } b && b.AsSpan().SequenceEqual(k.Blob)) return i;
            return int.MaxValue;
        }
        var keys = new List<IPrivateKeySource>();
        foreach (var (key, rank) in held.Select(k => (k, Rank(k))).OrderBy(k => k.Item2))
            if (rank != int.MaxValue || !host.Settings.IdentitiesOnly) keys.Add(new AgentKeySource(agent!, key));
        var locked = new List<KeyFile>();
        foreach (var file in files)
        {
            if (file.PublicOnly || (file.Blob is { } b && held.Any(k => k.Blob.AsSpan().SequenceEqual(b)))) continue;
            if (secrets.Key(file.Path) is { } unlocked) keys.Add(unlocked);
            else if (file.Encrypted) locked.Add(file);
            else
            {
                try
                {
                    var key = new PrivateKeyFile(file.Path);
                    secrets.Unlocked(file.Path, key);
                    keys.Add(key);
                }
                // A format or type SSH.NET does not read (a security key's stub): as if it were not there.
                catch (Exception e) when (e is SshException or NotSupportedException or IOException or UnauthorizedAccessException or FormatException
                    or ArgumentException or System.Security.Cryptography.CryptographicException) { }
            }
        }
        return (keys, locked);
    }
}
