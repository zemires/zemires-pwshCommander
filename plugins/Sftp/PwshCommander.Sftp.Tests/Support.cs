// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text;
using PwshCommander.Azure.Auth;
using PwshCommander.Sftp.Config;
using PwshCommander.Sftp.Ssh;

namespace PwshCommander.Sftp.Tests;

/// <summary>A temporary folder, removed at the end; stands in for ~/.ssh.</summary>
public sealed class TempDir : IDisposable
{
    public string Path { get; } = Directory.CreateTempSubdirectory("pcsftp").FullName;

    public string File(string name, string text = "")
    {
        var path = System.IO.Path.Combine(Path, name);
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
        System.IO.File.WriteAllText(path, text);
        return path;
    }

    public void Dispose() => Directory.Delete(Path, true);
}

static class Keys
{
    /// <summary>Bytes in the form of a public key; <paramref name="seed"/> makes them differ.</summary>
    public static byte[] Public(string type, byte seed) => new WireWriter().Text(type).Bytes(Enumerable.Repeat(seed, 32).ToArray()).ToArray();

    public static string Line(string names, byte[] key) => $"{names} {PublicKeys.Type(key)} {Convert.ToBase64String(key)}";

    /// <summary>The outside of an openssh-key-v1 file: enough to be inspected, not to sign.</summary>
    public static string OpenSsh(byte[] pub, string cipher)
    {
        byte[] body = [.. "openssh-key-v1\0"u8, .. new WireWriter().Text(cipher).Text(cipher == "none" ? "none" : "bcrypt").Text("").UInt32(1).Bytes(pub).Bytes(new byte[64]).ToArray()];
        return $"-----BEGIN OPENSSH PRIVATE KEY-----\n{Convert.ToBase64String(body, Base64FormattingOptions.InsertLineBreaks)}\n-----END OPENSSH PRIVATE KEY-----\n";
    }
}

static class Hosts
{
    public static SftpHost Make(string name = "web01", SshSettings? settings = null, HostSource source = HostSource.Typed) =>
        new("me@" + name, name, name, "me", 22, source, settings ?? new SshSettings());
}

sealed class FakeVault : ICredentialVault
{
    public readonly Dictionary<string, byte[]> Entries = [];

    public IReadOnlyList<(string Target, byte[] Secret)> Enumerate(string prefix) =>
        Entries.Where(e => e.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)).Select(e => (e.Key, e.Value)).ToList();

    public void Write(string target, string user, byte[] secret) => Entries[target] = secret;

    public bool Delete(string target) => Entries.Remove(target);
}

/// <summary>A server in memory: folders as path → entries.</summary>
sealed class FakeLink : ISftpLink
{
    public readonly Dictionary<string, List<RemoteEntry>> Folders = new() { ["/"] = [] };
    public readonly Dictionary<string, string> Files = [];
    public readonly HashSet<string> Denied = [];
    public int Lists, Stats;
    public bool Disposed;
    public Func<Exception?>? Fail;

    public bool IsConnected { get; set; } = true;
    public string Home => "/home/me";

    public FakeLink Folder(string path, params RemoteEntry[] entries)
    {
        Folders[path] = [.. entries];
        return this;
    }

    public static RemoteEntry File(string name, long length = 1) => new(name, RemoteKind.File, length, new DateTime(2026, 1, 2, 3, 4, 5, DateTimeKind.Utc), "rw-r--r--", 1000, 1000);
    public static RemoteEntry Dir(string name) => new(name, RemoteKind.Folder, 0, new DateTime(2026, 1, 2, 3, 4, 5, DateTimeKind.Utc), "rwxr-xr-x", 1000, 1000);

    void Check(string path)
    {
        if (Fail?.Invoke() is { } e) throw e;
        if (Denied.Contains(path)) throw new SftpDeniedException("denied " + path);
    }

    public IReadOnlyList<RemoteEntry> List(string path, CancellationToken ct)
    {
        Lists++;
        Check(path);
        return Folders.TryGetValue(path, out var l) ? l : throw new DirectoryNotFoundException(path);
    }

    public RemoteEntry? Stat(string path, CancellationToken ct)
    {
        Stats++;
        Check(path);
        var i = path.LastIndexOf('/');
        return Folders.TryGetValue(i == 0 ? "/" : path[..i], out var l) ? l.FirstOrDefault(e => e.Name == path[(i + 1)..]) : null;
    }

    public Stream OpenRead(string path, CancellationToken ct)
    {
        Check(path);
        return new MemoryStream(Encoding.UTF8.GetBytes(Files[path]));
    }

    public void Dispose()
    {
        Disposed = true;
        IsConnected = false;
    }
}

sealed class NoPrompts : ISignInPrompts
{
    public bool TrustHost(string host, string keyType, string fingerprint, bool otherTypesKnown) => false;
    public string? Passphrase(string keyFile) => null;
    public string? Password(string account) => null;
    public string? Answer(string instruction, string question, bool echo) => null;
    public bool SavePassword(string account) => false;
    public void Say(string message) { }
}
