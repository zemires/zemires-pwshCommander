// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text.Json;
using System.Text.Json.Nodes;

namespace PwshCommander.Sftp.Config;

public enum HostSource { Config, Remembered, Typed }

/// <summary>A host of the drive with everything a connection needs. <see cref="Folder"/> is its name on the drive,
/// <see cref="Alias"/> what the config was asked for.</summary>
public sealed record SftpHost(string Folder, string Alias, string HostName, string User, int Port, HostSource Source, SshSettings Settings)
{
    /// <summary><c>user@host:port</c>: the account a password belongs to.</summary>
    public string Account => $"{User}@{HostName.ToLowerInvariant()}:{Port}";

    /// <summary>What connections are shared by: hosts with the same way to the same account.</summary>
    internal string Key => $"{Account}|{Settings.ProxyJump}|{Settings.HostKeyAlias}|{string.Join(';', Settings.IdentityFiles ?? [])}";

    /// <summary>The name known_hosts has the host under.</summary>
    internal string KeyName => Settings.HostKeyAlias ?? HostName.ToLowerInvariant();
}

/// <summary>
/// The hosts of the drive: the config's, then the remembered ones, kept in
/// <c>%LOCALAPPDATA%\pwshCommander\sftp-hosts.json</c> (<c>PWSHCMD_SFTP_HOSTS_FILE</c> overrides it) as
/// <c>{"hosts": ["me@web01:2222"]}</c>. Written atomically; a file that cannot be read counts as empty.
/// </summary>
public sealed class SftpHosts(string file, Func<SshConfig> config)
{
    static readonly Lazy<SftpHosts> shared = new(() => new SftpHosts(DefaultFile(), () => SshConfig.Load()));

    public static SftpHosts Shared => shared.Value;

    static readonly object gate = new();

    static string DefaultFile() =>
        Environment.GetEnvironmentVariable("PWSHCMD_SFTP_HOSTS_FILE") is { Length: > 0 } f ? f
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "pwshCommander", "sftp-hosts.json");

    /// <summary>A config alias as one path segment without a colon.</summary>
    static string Segment(string alias) => alias.Replace(':', '#').Replace('\\', '#').Replace('/', '#');

    public IReadOnlyList<SftpHost> List()
    {
        var cfg = config();
        var all = cfg.Hosts.Select(a => Resolve(cfg, Segment(a), new HostSpec(null, a, null), HostSource.Config)).ToList();
        foreach (var spec in Read())
            if (!all.Any(h => Same(h.Folder, spec.Folder))) all.Add(Resolve(cfg, spec.Folder, spec, HostSource.Remembered));
        return all.OrderBy(h => h.Folder, StringComparer.OrdinalIgnoreCase).ToList();
    }

    /// <summary>The host of a folder's name: a listed one, or any <c>user@host</c>; null when it is neither.</summary>
    public SftpHost? Find(string folder)
    {
        var cfg = config();
        if (cfg.Hosts.FirstOrDefault(a => Same(Segment(a), folder)) is { } alias)
            return Resolve(cfg, Segment(alias), new HostSpec(null, alias, null), HostSource.Config);
        if (!HostSpec.TryParse(folder, out var spec)) return null;
        var remembered = Read().FirstOrDefault(r => Same(r.Folder, spec.Folder));
        if (remembered != null) return Resolve(cfg, remembered.Folder, remembered, HostSource.Remembered);
        return spec.User == null ? null : Resolve(cfg, spec.Folder, spec, HostSource.Typed);
    }

    /// <summary>A host named by the user or a ProxyJump, which need not be listed: <c>[user@]host[:port]</c>.</summary>
    internal SftpHost? Named(string text) =>
        Find(text) ?? (HostSpec.TryParse(text, out var spec) ? Resolve(config(), spec.Folder, spec, HostSource.Typed) : null);

    static SftpHost Resolve(SshConfig cfg, string folder, HostSpec spec, HostSource source)
    {
        var s = cfg.Lookup(spec.Host, spec.User);
        return new SftpHost(folder, spec.Host, s.HostName ?? spec.Host, spec.User ?? s.User ?? Environment.UserName, spec.Port ?? s.Port ?? 22, source, s);
    }

    static bool Same(string a, string b) => a.Equals(b, StringComparison.OrdinalIgnoreCase);

    // ---- remembered

    /// <summary>Remembers <c>user@host[:port]</c>; returns its folder's name.</summary>
    public string Add(string text)
    {
        if (!HostSpec.TryParse(text, out var spec)) throw new ArgumentException($"Not a host: '{text}'. Type {HostSpec.Expected}.");
        if (spec.User == null) spec = spec with { User = config().Lookup(spec.Host).User ?? Environment.UserName };
        lock (gate)
        {
            var all = Read();
            if (!all.Any(r => Same(r.Folder, spec.Folder))) Write([.. all, spec]);
        }
        return spec.Folder;
    }

    /// <summary>Remembers a host that connected; one of the config needs none, and failing to write is no error.</summary>
    internal void Remember(SftpHost host)
    {
        if (host.Source != HostSource.Typed) return;
        try { Add(host.Folder); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { }
    }

    /// <summary>Forgets a remembered host; false when it was not remembered.</summary>
    public bool Remove(string folder)
    {
        if (!HostSpec.TryParse(folder, out var spec)) return false;
        lock (gate)
        {
            var all = Read();
            var left = all.Where(r => !Same(r.Folder, spec.Folder)).ToList();
            if (left.Count == all.Count) return false;
            Write(left);
            return true;
        }
    }

    List<HostSpec> Read()
    {
        var all = new List<HostSpec>();
        try
        {
            if (!File.Exists(file)) return all;
            if (JsonNode.Parse(File.ReadAllText(file)) is JsonObject root && root["hosts"] is JsonArray list)
                foreach (var item in list)
                    if (item is JsonValue v && v.TryGetValue<string>(out var text) && HostSpec.TryParse(text, out var spec)) all.Add(spec);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { }
        return all;
    }

    void Write(IReadOnlyList<HostSpec> all)
    {
        var root = new JsonObject { ["hosts"] = new JsonArray(all.Select(h => (JsonNode)h.Folder.Replace('#', ':')).ToArray()) };
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var tmp = file + ".tmp";
        File.WriteAllText(tmp, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
        File.Move(tmp, file, overwrite: true);
    }
}
