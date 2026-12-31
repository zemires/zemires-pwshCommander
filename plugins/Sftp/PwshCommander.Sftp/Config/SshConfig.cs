// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Text;

namespace PwshCommander.Sftp.Config;

/// <summary>The settings <c>~/.ssh/config</c> gives a host; null where it says nothing. Paths are full paths.</summary>
public sealed record SshSettings
{
    public string? HostName { get; init; }
    public string? User { get; init; }
    public int? Port { get; init; }
    /// <summary>Null: the default ones; empty for <c>IdentityFile none</c>.</summary>
    public IReadOnlyList<string>? IdentityFiles { get; init; }
    public bool IdentitiesOnly { get; init; }
    public string? IdentityAgent { get; init; }
    public string? ProxyJump { get; init; }
    public string? ProxyCommand { get; init; }
    public int? ServerAliveInterval { get; init; }
    public IReadOnlyList<string>? UserKnownHostsFiles { get; init; }
    public string? HostKeyAlias { get; init; }
    public bool HashKnownHosts { get; init; }
}

/// <summary>
/// OpenSSH's client config, read only: <c>Host</c>, <c>Match</c> (all, host, originalhost, user, localuser; a block with
/// another criterion never applies) and <c>Include</c>. The first value of a keyword wins; IdentityFile adds up.
/// </summary>
public sealed class SshConfig
{
    sealed record Condition(bool IsHost, IReadOnlyList<string> Args);

    sealed record Directive(IReadOnlyList<Condition> Conditions, string Key, IReadOnlyList<string> Args);

    const int MaxDepth = 16;

    readonly string dir;
    readonly List<Directive> directives = [];
    readonly List<string> hosts = [];

    SshConfig(string dir) => this.dir = dir;

    /// <summary>The folder of config, keys and known_hosts: <c>~/.ssh</c>, or <c>PWSHCMD_SSH_DIR</c> (tests).</summary>
    public static string DefaultDir =>
        Environment.GetEnvironmentVariable("PWSHCMD_SSH_DIR") is { Length: > 0 } d ? d
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh");

    /// <summary>The config as it is now; an absent or unreadable file is an empty one.</summary>
    public static SshConfig Load(string? dir = null)
    {
        var config = new SshConfig(dir ?? DefaultDir);
        config.Read(Path.Combine(config.dir, "config"), [], 0);
        return config;
    }

    /// <summary>The names on <c>Host</c> lines that are no patterns, in the file's order.</summary>
    public IReadOnlyList<string> Hosts => hosts;

    void Read(string file, IReadOnlyList<Condition> outer, int depth)
    {
        if (depth > MaxDepth) return;
        string[] lines;
        try { lines = File.ReadAllLines(file); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return; }
        var conditions = outer;
        foreach (var line in lines)
        {
            var (key, args) = Split(line);
            if (key.Length == 0 || args.Count == 0) continue;
            switch (key)
            {
                case "host":
                    conditions = [.. outer, new Condition(true, args)];
                    foreach (var name in args)
                        if (name.IndexOfAny(['*', '?', '!']) < 0 && !hosts.Contains(name, StringComparer.OrdinalIgnoreCase)) hosts.Add(name);
                    break;
                case "match":
                    conditions = [.. outer, new Condition(false, args)];
                    break;
                case "include":
                    foreach (var pattern in args)
                        foreach (var included in Expand(pattern)) Read(included, conditions, depth + 1);
                    break;
                default:
                    directives.Add(new Directive(conditions, key, args));
                    break;
            }
        }
    }

    IEnumerable<string> Expand(string pattern)
    {
        var path = FullPath(pattern);
        if (path.IndexOfAny(['*', '?']) < 0) return [path];
        try
        {
            return Directory.GetFiles(Path.GetDirectoryName(path)!, Path.GetFileName(path)).Order(StringComparer.OrdinalIgnoreCase).ToArray();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { return []; }
    }

    /// <summary>A keyword (lower case) and its arguments: <c>Key a "b c"</c> or <c>Key=a</c>; empty for a comment.</summary>
    internal static (string Key, IReadOnlyList<string> Args) Split(string line)
    {
        line = line.Trim();
        if (line.Length == 0 || line[0] == '#') return ("", []);
        var end = line.IndexOfAny([' ', '\t', '=']);
        if (end < 0) return (line.ToLowerInvariant(), []);
        var key = line[..end].ToLowerInvariant();
        var rest = line[end..].TrimStart();
        if (rest.StartsWith('=')) rest = rest[1..].TrimStart();
        // The command is the rest of the line as it is.
        if (key == "proxycommand") return (key, rest.Length == 0 ? [] : [rest]);
        var args = new List<string>();
        var word = new StringBuilder();
        var quoted = false;
        var any = false;
        foreach (var c in rest)
        {
            if (c == '"') { quoted = !quoted; any = true; }
            else if (!quoted && c is ' ' or '\t')
            {
                if (any) args.Add(word.ToString());
                word.Clear();
                any = false;
            }
            else if (c == '#' && !quoted && !any) break;
            else { word.Append(c); any = true; }
        }
        if (any) args.Add(word.ToString());
        return (key, args);
    }

    /// <summary>What the config says about a host, as <c>ssh [user@]alias</c> would use it.</summary>
    public SshSettings Lookup(string alias, string? user = null)
    {
        var first = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        var identities = new List<string>();
        foreach (var d in directives)
        {
            var hostName = first.TryGetValue("hostname", out var h) ? h[0].Replace("%h", alias) : alias;
            var asUser = user ?? (first.TryGetValue("user", out var u) ? u[0] : Environment.UserName);
            if (!d.Conditions.All(c => Applies(c, alias, hostName, asUser))) continue;
            if (d.Key == "identityfile") identities.Add(d.Args[0]);
            else first.TryAdd(d.Key, d.Args);
        }
        string? One(string key) => first.TryGetValue(key, out var v) ? v[0] : null;
        int? Number(string key) => int.TryParse(One(key), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : null;
        bool Yes(string key) => One(key) is { } v && (v.Equals("yes", StringComparison.OrdinalIgnoreCase) || v.Equals("true", StringComparison.OrdinalIgnoreCase));

        var name = (One("hostname") ?? alias).Replace("%h", alias);
        var remoteUser = user ?? One("user") ?? Environment.UserName;
        var port = Number("port") is { } p and > 0 and < 65536 ? p : (int?)null;
        string Tokens(string s) => ExpandTokens(s, alias, name, remoteUser, port ?? 22);
        string? None(string? s) => s == null || s.Equals("none", StringComparison.OrdinalIgnoreCase) ? null : s;
        return new SshSettings
        {
            HostName = name,
            User = One("user"),
            Port = port,
            IdentityFiles = identities.Count == 0 ? null : identities.Where(i => None(i) != null).Select(i => FullPath(Tokens(i))).Distinct(StringComparer.OrdinalIgnoreCase).ToList(),
            IdentitiesOnly = Yes("identitiesonly"),
            IdentityAgent = One("identityagent"),
            ProxyJump = None(One("proxyjump")),
            ProxyCommand = None(One("proxycommand")),
            ServerAliveInterval = Number("serveraliveinterval"),
            UserKnownHostsFiles = first.TryGetValue("userknownhostsfile", out var files)
                ? files.Where(f => None(f) != null && f != "/dev/null").Select(f => FullPath(Tokens(f))).ToList() : null,
            HostKeyAlias = One("hostkeyalias"),
            HashKnownHosts = Yes("hashknownhosts"),
        };
    }

    static bool Applies(Condition c, string alias, string hostName, string user)
    {
        if (c.IsHost) return Matches(c.Args, alias);
        for (var i = 0; i < c.Args.Count; i++)
        {
            var criterion = c.Args[i].ToLowerInvariant();
            if (criterion == "all") continue;
            var negated = criterion.StartsWith('!');
            var value = criterion.TrimStart('!') switch
            {
                "host" => hostName,
                "originalhost" => alias,
                "user" => user,
                "localuser" => Environment.UserName,
                _ => null,
            };
            if (value == null || ++i >= c.Args.Count) return false;
            if (Matches(c.Args[i].Split(','), value) == negated) return false;
        }
        return true;
    }

    /// <summary>Whether a pattern list matches: one pattern does, and none with <c>!</c>.</summary>
    internal static bool Matches(IEnumerable<string> patterns, string value)
    {
        var hit = false;
        foreach (var p in patterns)
        {
            if (p.StartsWith('!')) { if (Wildcard(p.AsSpan(1), value)) return false; }
            else hit |= Wildcard(p, value);
        }
        return hit;
    }

    static bool Wildcard(ReadOnlySpan<char> pattern, ReadOnlySpan<char> value) =>
        // MatchesSimpleExpression takes "\" as an escape; no host or user name has one that matters here.
        System.IO.Enumeration.FileSystemName.MatchesSimpleExpression(pattern, value, ignoreCase: true);

    static string ExpandTokens(string s, string alias, string host, string user, int port)
    {
        if (!s.Contains('%')) return s;
        var b = new StringBuilder();
        for (var i = 0; i < s.Length; i++)
        {
            if (s[i] != '%' || i + 1 == s.Length) { b.Append(s[i]); continue; }
            var c = s[++i];
            b.Append(c switch
            {
                '%' => "%",
                'd' => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                'h' => host,
                'n' => alias,
                'p' => port.ToString(CultureInfo.InvariantCulture),
                'r' => user,
                'u' => Environment.UserName,
                _ => "%" + c,
            });
        }
        return b.ToString();
    }

    /// <summary><c>~</c> is the user's folder (<c>~/.ssh</c> the config's), a relative path is below the config's.</summary>
    string FullPath(string path)
    {
        path = path.Replace('/', '\\');
        if (path.StartsWith(@"~\.ssh\", StringComparison.OrdinalIgnoreCase)) return Path.Combine(dir, path[7..]);
        if (path.StartsWith(@"~\", StringComparison.Ordinal))
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), path[2..]);
        return Path.IsPathRooted(path) ? path : Path.Combine(dir, path);
    }
}
