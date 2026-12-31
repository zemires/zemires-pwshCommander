// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Security.Cryptography;
using System.Text;
using PwshCommander.Sftp.Config;

namespace PwshCommander.Sftp.Ssh;

public enum HostKeyStatus
{
    /// <summary>The host has this key.</summary>
    Known,
    /// <summary>No key of this type is known for the host.</summary>
    Unknown,
    /// <summary>The host is known with another key of this type.</summary>
    Changed,
    /// <summary>The key is marked <c>@revoked</c>.</summary>
    Revoked,
}

/// <summary>A verdict, and the line it comes from (Changed, Revoked).</summary>
public sealed record HostKeyCheck(HostKeyStatus Status, string? File = null, int Line = 0);

/// <summary>
/// OpenSSH's known_hosts files: names with wildcards and <c>!</c>, hashed names (<c>|1|salt|hash</c>),
/// <c>[host]:port</c>, <c>@revoked</c>. <c>@cert-authority</c> lines are skipped (host certificates are not used). The files
/// are read at each question, and only <see cref="Append"/> writes, one line at the end.
/// </summary>
public sealed class KnownHosts(IReadOnlyList<string> files)
{
    sealed record Entry(string Names, bool Revoked, string Type, byte[] Key, string File, int Line);

    /// <summary>The files a host's settings name, else <c>known_hosts</c> and <c>known_hosts2</c>.</summary>
    public static KnownHosts For(SftpHost host) =>
        new(host.Settings.UserKnownHostsFiles ??
            [Path.Combine(SshConfig.DefaultDir, "known_hosts"), Path.Combine(SshConfig.DefaultDir, "known_hosts2")]);

    static string Name(string host, int port) => port == 22 ? host : $"[{host}]:{port}";

    public HostKeyCheck Check(string host, int port, byte[] key)
    {
        var entries = Entries();
        if (entries.FirstOrDefault(e => e.Revoked && e.Key.AsSpan().SequenceEqual(key) && (Has(e, Name(host, port)) || Has(e, host))) is { } revoked)
            return new HostKeyCheck(HostKeyStatus.Revoked, revoked.File, revoked.Line);
        var check = Check(entries, Name(host, port), key);
        // As OpenSSH: a key known for the host's plain name counts on another port too, but only as a match.
        if (check.Status == HostKeyStatus.Unknown && port != 22 && Check(entries, host, key).Status == HostKeyStatus.Known)
            return new HostKeyCheck(HostKeyStatus.Known);
        return check;
    }

    static HostKeyCheck Check(List<Entry> entries, string name, byte[] key)
    {
        var type = PublicKeys.Type(key);
        Entry? other = null;
        foreach (var e in entries)
        {
            if (e.Revoked || e.Type != type || !Has(e, name)) continue;
            if (e.Key.AsSpan().SequenceEqual(key)) return new HostKeyCheck(HostKeyStatus.Known);
            other ??= e;
        }
        return other == null ? new HostKeyCheck(HostKeyStatus.Unknown) : new HostKeyCheck(HostKeyStatus.Changed, other.File, other.Line);
    }

    /// <summary>The key types known for a host: to be asked for first, so that a server with several keys shows one
    /// that can be checked.</summary>
    public IReadOnlyList<string> KnownTypes(string host, int port)
    {
        var entries = Entries().Where(e => !e.Revoked).ToList();
        var own = entries.Where(e => Has(e, Name(host, port))).ToList();
        if (own.Count == 0) own = entries.Where(e => Has(e, host)).ToList();
        return own.Select(e => e.Type).Distinct().ToList();
    }

    static bool Has(Entry e, string name)
    {
        if (!e.Names.StartsWith('|')) return SshConfig.Matches(e.Names.Split(','), name);
        // |1|salt|HMAC-SHA1(salt, name): one name per line.
        var parts = e.Names.Split('|');
        if (parts.Length != 4 || parts[1] != "1") return false;
        try
        {
            var hash = HMACSHA1.HashData(Convert.FromBase64String(parts[2]), Encoding.UTF8.GetBytes(name));
            return hash.AsSpan().SequenceEqual(Convert.FromBase64String(parts[3]));
        }
        catch (FormatException) { return false; }
    }

    List<Entry> Entries()
    {
        var all = new List<Entry>();
        foreach (var file in files)
        {
            string[] lines;
            try { lines = File.ReadAllLines(file); }
            catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { continue; }
            // Unreadable is not "unknown": the user would be asked to trust a key the file may contradict.
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                throw new SftpConnectException($"{file} cannot be read, so the host's key cannot be checked: {e.Message}", e);
            }
            for (var i = 0; i < lines.Length; i++)
            {
                var parts = lines[i].Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries).AsSpan();
                if (parts.Length == 0 || parts[0].StartsWith('#')) continue;
                var revoked = parts[0] == "@revoked";
                if (parts[0].StartsWith('@'))
                {
                    if (!revoked) continue;
                    parts = parts[1..];
                }
                if (parts.Length < 3 || PublicKeys.FromBase64(parts[1], parts[2]) is not { } key) continue;
                all.Add(new Entry(parts[0], revoked, parts[1], key, file, i + 1));
            }
        }
        return all;
    }

    /// <summary>Adds the host's key to the first file; returns that file, or null when the settings name none.</summary>
    public string? Append(string host, int port, byte[] key, bool hashName)
    {
        if (files.Count == 0) return null;
        var name = Name(host, port);
        if (hashName)
        {
            var salt = RandomNumberGenerator.GetBytes(20);
            name = $"|1|{Convert.ToBase64String(salt)}|{Convert.ToBase64String(HMACSHA1.HashData(salt, Encoding.UTF8.GetBytes(name)))}";
        }
        var file = files[0];
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        using var stream = new FileStream(file, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read);
        var newline = false;
        if (stream.Length > 0)
        {
            stream.Seek(-1, SeekOrigin.End);
            newline = stream.ReadByte() != '\n';
        }
        stream.Seek(0, SeekOrigin.End);
        stream.Write(Encoding.UTF8.GetBytes($"{(newline ? "\n" : "")}{name} {PublicKeys.Type(key)} {Convert.ToBase64String(key)}\n"));
        return file;
    }
}
