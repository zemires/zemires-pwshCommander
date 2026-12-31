// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Sftp.Config;

namespace PwshCommander.Sftp.Ssh;

/// <summary>A private key file as far as it can be read without its passphrase.</summary>
/// <param name="Blob">The public key, from the file itself (OpenSSH's format) or the .pub file next to it.</param>
/// <param name="PublicOnly">The path names a public key: it selects a key of the agent.</param>
public sealed record KeyFile(string Path, byte[]? Blob, bool Encrypted, bool PublicOnly)
{
    const int MaxSize = 64 * 1024;
    const string OpenSshHeader = "-----BEGIN OPENSSH PRIVATE KEY-----";
    const string OpenSshFooter = "-----END OPENSSH PRIVATE KEY-----";

    static readonly string[] Defaults = ["id_ed25519", "id_ecdsa", "id_rsa"];

    /// <summary>The key files of a host: its IdentityFiles, else the default ones; those that exist.</summary>
    public static IReadOnlyList<KeyFile> For(SftpHost host)
    {
        IEnumerable<string> paths = host.Settings.IdentityFiles ?? Defaults.Select(d => System.IO.Path.Combine(SshConfig.DefaultDir, d));
        return paths.Select(Inspect).OfType<KeyFile>().ToList();
    }

    /// <summary>What a file holds, or null when there is neither a key nor its .pub.</summary>
    public static KeyFile? Inspect(string path)
    {
        var text = Read(path);
        var pub = Read(path + ".pub") is { } p ? PublicKeys.FromLine(p) : null;
        if (text == null) return pub == null ? null : new KeyFile(path, pub, false, true);
        if (PublicKeys.FromLine(text) is { } itself) return new KeyFile(path, itself, false, true);
        if (text.Contains(OpenSshHeader, StringComparison.Ordinal) && OpenSsh(text) is var (blob, encrypted))
            return new KeyFile(path, blob, encrypted, false);
        if (!text.Contains("PRIVATE KEY-----", StringComparison.Ordinal) && !text.StartsWith("PuTTY-User-Key-File-", StringComparison.Ordinal)) return null;
        var locked = text.Contains("BEGIN ENCRYPTED PRIVATE KEY", StringComparison.Ordinal) || text.Contains("Proc-Type: 4,ENCRYPTED", StringComparison.Ordinal)
            || (text.StartsWith("PuTTY", StringComparison.Ordinal) && !text.Contains("Encryption: none", StringComparison.Ordinal));
        return new KeyFile(path, pub, locked, false);
    }

    static string? Read(string path)
    {
        try
        {
            var info = new FileInfo(path);
            return info.Exists && info.Length <= MaxSize ? File.ReadAllText(path) : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { return null; }
    }

    /// <summary>openssh-key-v1: the public key is outside the encrypted part.</summary>
    static (byte[] Blob, bool Encrypted)? OpenSsh(string text)
    {
        try
        {
            var start = text.IndexOf(OpenSshHeader, StringComparison.Ordinal) + OpenSshHeader.Length;
            var end = text.IndexOf(OpenSshFooter, start, StringComparison.Ordinal);
            if (end < 0) return null;
            var data = Convert.FromBase64String(text[start..end]);
            ReadOnlySpan<byte> magic = "openssh-key-v1\0"u8;
            if (!data.AsSpan().StartsWith(magic)) return null;
            var r = new WireReader(data.AsSpan(magic.Length));
            var cipher = r.Text();
            r.Text(); // the key derivation and its options
            r.Bytes();
            return r.UInt32() == 0 ? null : (r.Bytes(), cipher != "none");
        }
        catch (Exception e) when (e is FormatException or InvalidDataException) { return null; }
    }
}
