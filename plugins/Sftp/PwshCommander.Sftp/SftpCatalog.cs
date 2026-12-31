// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Sftp.Config;
using PwshCommander.Sftp.Ssh;

namespace PwshCommander.Sftp;

/// <summary>
/// What the SFTP: drive shows, one catalog per process (<see cref="Shared"/>; thread-safe, no lock held during a request).
/// The root and the hosts need no network. <see cref="List"/> always asks the server; <see cref="Find"/> takes an item
/// from the parent's listing when that is at most <see cref="Fresh"/> old. That something is <b>not</b> there only the server
/// says: a copy replaces what it was told does not exist.
/// </summary>
public sealed class SftpCatalog
{
    public static readonly TimeSpan Fresh = TimeSpan.FromSeconds(5);
    /// <summary>Listings kept; the oldest go first.</summary>
    const int MaxListings = 64;

    static readonly Lazy<SftpCatalog> shared = new(() => new SftpCatalog(SftpHosts.Shared, SftpConnections.Shared, TimeProvider.System));

    public static SftpCatalog Shared => shared.Value;

    readonly SftpHosts hosts;
    readonly SftpConnections connections;
    readonly TimeProvider clock;
    readonly object gate = new();
    readonly Dictionary<string, (DateTimeOffset At, IReadOnlyList<SftpItem> Items)> listings = new(StringComparer.Ordinal);

    internal SftpCatalog(SftpHosts hosts, SftpConnections connections, TimeProvider clock)
    {
        this.hosts = hosts;
        this.connections = connections;
        this.clock = clock;
    }

    public const string NoHostMessage =
        "No SSH host found: add one with Add-SftpHost user@host (F7 here), or a Host entry in ~/.ssh/config, then Ctrl+R.";

    SftpHost Host(SftpPath p) =>
        hosts.Find(p.Host) ?? throw new DirectoryNotFoundException($"There is no SSH host \"{p.Host}\": type {HostSpec.Expected}, or add it to ~/.ssh/config.");

    static string Key(SftpHost host, string remote) => host.Key + "|" + remote;

    // ---- for changes (SftpStore)

    internal T Use<T>(SftpPath p, Func<ISftpLink, T> call, CancellationToken ct) => connections.Use(Host(p), call, ct);

    internal bool SameHost(SftpPath a, SftpPath b) => Host(a).Key == Host(b).Key;

    /// <summary>Drops the listings that a change at a path made wrong: of its folder, and of what is below it.</summary>
    internal void Forget(SftpPath p)
    {
        if (hosts.Find(p.Host) is not { } host) return;
        var self = Key(host, p.Remote);
        lock (gate)
        {
            listings.Remove(Key(host, p.Parent.Remote));
            foreach (var k in listings.Keys.Where(k => k == self || k.StartsWith(self + "/", StringComparison.Ordinal)).ToList()) listings.Remove(k);
        }
    }

    // ---- listings

    /// <summary>The children of a folder. Those whose names no path can address are left out: <paramref name="skipped"/>
    /// gets their number (and may throw: the listing then fails).</summary>
    public IReadOnlyList<SftpItem> List(SftpPath p, CancellationToken ct, Action<int>? skipped = null)
    {
        if (p.IsRoot)
        {
            var all = hosts.List();
            return all.Count > 0 ? all.Select(HostItem).ToList() : throw new DirectoryNotFoundException(NoHostMessage);
        }
        var host = Host(p);
        var entries = connections.Use(host, link => link.List(p.Remote, ct), ct);
        var shown = entries.Where(e => SftpPath.Addressable(e.Name)).ToList();
        if (shown.Count < entries.Count) skipped?.Invoke(entries.Count - shown.Count);
        var items = shown.Select(e => Item(host, p.Child(e.Name), e))
            .OrderBy(i => i.PSIsContainer ? 0 : 1).ThenBy(i => i.Name, StringComparer.OrdinalIgnoreCase).ThenBy(i => i.Name, StringComparer.Ordinal)
            .ToList();
        lock (gate)
        {
            if (listings.Count >= MaxListings) listings.Remove(listings.MinBy(l => l.Value.At).Key);
            listings[Key(host, p.Remote)] = (clock.GetUtcNow(), items);
        }
        return items;
    }

    SftpItem HostItem(SftpHost h) => new()
    {
        Name = h.Folder, PSIsContainer = true, Kind = "Host", HostName = h.HostName, User = h.User, Port = h.Port, Connected = connections.IsConnected(h),
        Source = h.Source switch { HostSource.Config => "ssh config", HostSource.Remembered => "remembered", _ => "typed" }, Url = Url(h, "/"),
    };

    static SftpItem Item(SftpHost host, SftpPath p, RemoteEntry e) => new()
    {
        Name = e.Name, PSIsContainer = e.Kind == RemoteKind.Folder, Kind = e.Kind.ToString(),
        Length = e.Kind == RemoteKind.File ? e.Length : null,
        LastWriteTime = e.LastWriteUtc <= DateTime.UnixEpoch ? null : DateTime.SpecifyKind(e.LastWriteUtc, DateTimeKind.Utc).ToLocalTime(),
        RemotePath = p.Remote, Mode = e.Mode, UserId = e.UserId, GroupId = e.GroupId, IsLink = e.IsLink, Target = e.Target, Url = Url(host, p.Remote),
    };

    static string Url(SftpHost h, string remote) =>
        $"sftp://{Uri.EscapeDataString(h.User)}@{h.HostName}{(h.Port == 22 ? "" : ":" + h.Port)}{string.Join('/', remote.Split('/').Select(Uri.EscapeDataString))}";

    // ---- one item

    /// <summary>The item at a path, or null when there is none.</summary>
    public SftpItem? Find(SftpPath p, CancellationToken ct) => Find(p, ct, now: false);

    /// <param name="now">Ask the server also when a fresh listing has the item: its size and time may have changed.</param>
    internal SftpItem? Find(SftpPath p, CancellationToken ct, bool now)
    {
        if (p.IsRoot) return new SftpItem { Name = SftpProvider.ProviderName, PSIsContainer = true, Kind = "Root" };
        var host = hosts.Find(p.Host);
        if (host == null) return null;
        if (p.IsHost) return HostItem(host);
        if (!now) lock (gate)
            if (listings.TryGetValue(Key(host, p.Parent.Remote), out var l) && clock.GetUtcNow() - l.At <= Fresh
                && l.Items.FirstOrDefault(i => i.Name == p.Name) is { } listed)
                return listed;
        return connections.Use(host, link => link.Stat(p.Remote, ct), ct) is { } e ? Item(host, p, e) : null;
    }

    public Stream OpenRead(SftpPath p, CancellationToken ct)
    {
        var item = p.IsRoot || p.IsHost ? null : Find(p, ct) ?? throw new FileNotFoundException("There is no file " + p.Display);
        // Opening a FIFO or a device could wait for ever.
        if (item is not { Kind: nameof(RemoteKind.File) }) throw new NotSupportedException($"Not a file that can be read: {p.Display}");
        return connections.OpenRead(Host(p), p.Remote, ct);
    }

    /// <summary>The bytes below a folder; links are not followed (they may lead out of it, or back into it).</summary>
    public long FolderSize(SftpPath p, CancellationToken ct)
    {
        var host = Host(p);
        long total = 0;
        var folders = new Stack<string>([p.Remote]);
        while (folders.TryPop(out var folder))
        {
            ct.ThrowIfCancellationRequested();
            IReadOnlyList<RemoteEntry> entries;
            try { entries = connections.Use(host, link => link.List(folder, ct), ct); }
            // As for folders on disk: what cannot be read is not counted.
            catch (Exception e) when (folder != p.Remote && e is SftpDeniedException or DirectoryNotFoundException) { continue; }
            foreach (var e in entries)
            {
                if (e.IsLink) continue;
                if (e.Kind == RemoteKind.Folder) folders.Push(folder == "/" ? "/" + e.Name : folder + "/" + e.Name);
                else total += e.Length;
            }
        }
        return total;
    }

    // ---- for the entry script

    static SftpPath HostOf(string path) =>
        SftpPath.Parse(path) is { IsRoot: false } p ? p : throw new ArgumentException($"Names no host: '{path}'. Type {HostSpec.Expected}.");

    /// <summary>The drive path of the folder the host's server starts in (the user's home).</summary>
    public static string HomePath(string path)
    {
        var p = HostOf(path);
        var home = SftpConnections.Shared.Use(Shared.Host(p), link => link.Home, CancellationToken.None);
        return SftpPath.Parse(p.Host + "/" + home).Display;
    }

    /// <summary>The ssh command (PowerShell text) for a terminal in a folder, or in a file's folder; for the host itself,
    /// where the server puts the user. Asks nothing of a host that is not connected: ssh signs in itself.</summary>
    public static string ShellCommand(string path) => Shared.Shell(HostOf(path));

    internal string Shell(SftpPath p)
    {
        var host = Host(p);
        if (!p.IsHost && connections.IsConnected(host))
        {
            try { if (Find(p, CancellationToken.None) is { PSIsContainer: false }) p = p.Parent; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* ssh says what is wrong */ }
        }
        return SshCommand.For(host, p.IsHost ? null : p.Remote);
    }

    /// <summary>Remembers a host; returns its drive path.</summary>
    public static string AddHost(string host) => new SftpPath(SftpHosts.Shared.Add(SftpPath.WithoutQualifier(host).Trim('\\', '/')), "/").Display;

    /// <summary>Forgets a remembered host; false when it was none.</summary>
    public static bool RemoveHost(string path) => SftpHosts.Shared.Remove(HostOf(path).Host);

    /// <summary>Removes the password saved for a host; false when there was none.</summary>
    public static bool RemoveCredential(string path) => Secrets.Shared.Remove(Shared.Host(HostOf(path)));
}
