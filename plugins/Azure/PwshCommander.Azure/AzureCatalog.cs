// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Connections;
using PwshCommander.Azure.Rest;

namespace PwshCommander.Azure;

/// <summary>
/// What the Az: drive shows, one catalog per process (<see cref="Shared"/>, used by the main session, every
/// listing runspace and thread jobs alike; thread-safe, no lock held during a request).
/// <list type="bullet">
/// <item><see cref="List"/> always asks Azure; it rebuilds the name → id lookups of that level (tenants by default
/// domain, subscriptions by folder name, accounts by name) and keeps the items as the folder's listing.</item>
/// <item><see cref="Find"/> answers from the parent's listing when it is at most <see cref="Fresh"/> old, else with
/// one request (two for a blob path: its folder, then the blob).</item>
/// <item>Virtual folders (<see cref="AddVirtualFolder"/>) are merged into listings until Azure shows a blob below
/// them.</item>
/// </list>
/// A path that names both a blob and a folder (blob <c>a</c> next to <c>a/x</c>) is the folder for
/// <see cref="Find"/>, so it can be entered; listings show both.
/// </summary>
public sealed class AzureCatalog
{
    public static readonly TimeSpan Fresh = TimeSpan.FromSeconds(5);

    static readonly Lazy<AzureCatalog> shared = new(() => new AzureCatalog(new ArmClient(), new BlobClient(), TimeProvider.System));

    public static AzureCatalog Shared => shared.Value;

    readonly ArmClient arm;
    readonly BlobClient blobs;
    readonly TimeProvider clock;
    readonly object gate = new();

    IReadOnlyList<TenantInfo>? tenants;
    /// <summary>Subscriptions by tenant id, with their folder names.</summary>
    readonly Dictionary<string, IReadOnlyList<(string Folder, SubscriptionInfo Sub)>> subscriptions = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>Accounts by "tenant id|subscription id".</summary>
    readonly Dictionary<string, IReadOnlyList<AccountInfo>> accounts = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>The last listing of each folder (<see cref="Key"/>).</summary>
    readonly Dictionary<string, (DateTimeOffset At, IReadOnlyList<AzureItem> Items)> listings = new(StringComparer.Ordinal);
    /// <summary>Virtual folders by container (<see cref="Key"/> of the container): their blob paths.</summary>
    readonly Dictionary<string, HashSet<string>> virtualFolders = new(StringComparer.Ordinal);
    /// <summary>Whether a connection's account has a hierarchical namespace, by endpoint and connection.</summary>
    readonly Dictionary<string, bool> hierarchical = new(StringComparer.OrdinalIgnoreCase);

    public AzureCatalog(ArmClient arm, BlobClient blobs, TimeProvider clock)
    {
        this.arm = arm;
        this.blobs = blobs;
        this.clock = clock;
    }

    /// <summary>Tenants, subscriptions, accounts and containers compare without case (Azure's names do);
    /// blob names with it.</summary>
    static string Key(AzurePath p) =>
        $"{p.Tenant}\\{p.Subscription}\\{p.Account}\\{p.Container}".ToLowerInvariant() + "|" + p.BlobPath;

    static string ContainerKey(AzurePath p) => Key(p with { BlobPath = "" });

    static StringComparison Comparison(AzureLevel childLevel) =>
        childLevel == AzureLevel.Blob ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;

    /// <summary>A tenant's folder: its default domain (made path-safe, though domains are), else its id.</summary>
    public static string TenantFolder(TenantInfo t) => string.IsNullOrEmpty(t.DefaultDomain) ? t.Id : AzureNames.PathSafe(t.DefaultDomain);

    // ---- listings

    /// <summary>The children of a folder, always from Azure. Children whose names a path cannot address (empty,
    /// <c>.</c>, <c>..</c>, with <c>\</c>) are left out, with one <paramref name="warn"/> per listing; when
    /// <paramref name="skipped"/> is given, it gets their number instead (and may throw: the listing then fails).</summary>
    public IReadOnlyList<AzureItem> List(AzurePath p, CancellationToken ct, Action<string>? warn = null, Action<int>? skipped = null)
    {
        IReadOnlyList<AzureItem> items = p.Level switch
        {
            AzureLevel.Root => ListRoot(ct, warn),
            AzureLevel.Tenant => ListSubscriptions(p, ct),
            AzureLevel.Subscription => ListAccounts(p, ct),
            AzureLevel.Account => ListContainers(p, ct),
            _ => ListFolder(p, ct, warn, skipped),
        };
        // The root without its tenants (no sign-in) is not kept: a tenant's path must say why, not "not found".
        if (p.Level != AzureLevel.Root) lock (gate) listings[Key(p)] = (clock.GetUtcNow(), items);
        return items;
    }

    /// <summary>Running emulators and saved connections, then the tenants. With any of the former a failing Entra
    /// sign-in is only a warning, so they can be used without one.</summary>
    IReadOnlyList<AzureItem> ListRoot(CancellationToken ct, Action<string>? warn)
    {
        // The emulators' ports are tried while Azure is asked. Warnings wait: they belong on this thread.
        var warnings = new List<string>();
        var connections = AzureConnections.Shared;
        var local = Task.Run(() => connections.Items(warnings.Add, ct), CancellationToken.None);
        IReadOnlyList<AzureItem> tenants = [];
        Exception? failure = null;
        try { tenants = ListTenants(ct); }
        catch (Exception e) when (e is AzureSignInException or AzureRequestException) { failure = e; }
        var items = local.GetAwaiter().GetResult();
        ct.ThrowIfCancellationRequested();
        if (failure != null && items.Count == 0) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(failure);
        foreach (var w in warnings) warn?.Invoke(w);
        if (failure != null) warn?.Invoke("Tenants are not shown. " + failure.Message);
        return items.Concat(tenants).ToList();
    }

    IReadOnlyList<AzureItem> ListTenants(CancellationToken ct)
    {
        var list = arm.Tenants(ct);
        var items = list.Select(t => new AzureItem
        {
            Name = TenantFolder(t), PSIsContainer = true, Kind = "Tenant", DisplayName = t.DisplayName, TenantId = t.Id,
        }).ToList();
        lock (gate)
        {
            tenants = list;
            listings[Key(AzurePath.Parse(""))] = (clock.GetUtcNow(), items);
        }
        return items;
    }

    IReadOnlyList<AzureItem> ListSubscriptions(AzurePath p, CancellationToken ct)
    {
        var tenant = Tenant(p.Tenant, ct);
        var named = Folders(arm.Subscriptions(tenant.Id, ct));
        lock (gate) subscriptions[tenant.Id] = named;
        return named.Select(s => new AzureItem
        {
            Name = s.Folder, PSIsContainer = true, Kind = "Subscription", DisplayName = s.Sub.DisplayName,
            SubscriptionId = s.Sub.Id, State = s.Sub.State, TenantId = tenant.Id,
        }).ToList();
    }

    /// <summary>The subscriptions' folder names: the display name (with the id's start when two share it), or the id
    /// for a subscription without one.</summary>
    internal static IReadOnlyList<(string Folder, SubscriptionInfo Sub)> Folders(IReadOnlyList<SubscriptionInfo> subs)
    {
        static string Name(SubscriptionInfo s) => string.IsNullOrEmpty(s.DisplayName) ? s.Id : s.DisplayName;
        var counts = subs.GroupBy(Name, StringComparer.OrdinalIgnoreCase).ToDictionary(g => g.Key, g => g.Count(), StringComparer.OrdinalIgnoreCase);
        return subs.Select(s => (AzureNames.SubscriptionFolder(Name(s), s.Id, counts[Name(s)] > 1), s)).ToList();
    }

    IReadOnlyList<AzureItem> ListAccounts(AzurePath p, CancellationToken ct)
    {
        var (tenant, sub) = ResolveSubscription(p, ct);
        var list = arm.Accounts(tenant.Id, sub.Id, ct);
        lock (gate) accounts[tenant.Id + "|" + sub.Id] = list;
        return list.Select(a => new AzureItem
        {
            Name = a.Name, PSIsContainer = true, Kind = "StorageAccount", Location = a.Location, Sku = a.Sku,
            AccountKind = a.Kind, HnsEnabled = a.HnsEnabled, BlobEndpoint = AzureRequestException.WithoutQuery(a.BlobEndpoint),
        }).ToList();
    }

    IReadOnlyList<AzureItem> ListContainers(AzurePath p, CancellationToken ct)
    {
        var (tenant, _, acct) = Resolve(p, ct);
        return blobs.ListContainers(acct, tenant.Id, ct).Select(c => new AzureItem
        {
            Name = c.Name, PSIsContainer = true, Kind = "Container", LastWriteTime = AzureItem.Local(c.LastModifiedUtc),
            PublicAccess = c.PublicAccess, LeaseState = c.LeaseState, Url = TryUrl(() => BlobClient.ContainerUrl(acct, c.Name)),
        }).ToList();
    }

    IReadOnlyList<AzureItem> ListFolder(AzurePath p, CancellationToken ct, Action<string>? warn, Action<int>? onSkipped)
    {
        var (tenant, _, acct) = Resolve(p, ct);
        var prefix = p.BlobPrefix;
        var folders = new Dictionary<string, AzureItem>(StringComparer.Ordinal);
        var files = new List<AzureItem>();
        var skipped = 0;
        foreach (var page in blobs.ListBlobs(acct, tenant.Id, p.Container, prefix, "/", null, ct))
        {
            foreach (var pre in page.Prefixes)
            {
                var name = pre.StartsWith(prefix, StringComparison.Ordinal) ? pre[prefix.Length..].TrimEnd('/') : "";
                if (!Usable(name)) { skipped++; continue; }
                folders.TryAdd(name, AzureItem.Folder(name));
            }
            foreach (var b in page.Blobs)
            {
                var name = b.Name.StartsWith(prefix, StringComparison.Ordinal) ? b.Name[prefix.Length..] : "";
                if (!Usable(name)) { skipped++; continue; }
                // A hierarchical-namespace directory: the folder of that name (with its prefix, or empty).
                if (b.IsDirectoryMarker) folders[name] = AzureItem.Folder(name, AzureItem.Local(b.LastModifiedUtc));
                else files.Add(BlobItem(acct, p.Container, b, name));
            }
        }
        if (skipped > 0 && onSkipped != null) onSkipped(skipped);
        else if (skipped > 0)
            warn?.Invoke($"{skipped} item(s) in Az:\\{p.ToProviderPath()} have names an Az: path cannot address (empty, \".\", \"..\" or with \"\\\") and are not shown.");

        lock (gate)
        {
            if (virtualFolders.TryGetValue(ContainerKey(p), out var set))
            {
                // A folder Azure shows now has a blob below it: no longer virtual.
                set.RemoveWhere(v => folders.ContainsKey(v.StartsWith(prefix, StringComparison.Ordinal) ? v[prefix.Length..] : "\0"));
                foreach (var v in set)
                {
                    if (!v.StartsWith(prefix, StringComparison.Ordinal)) continue;
                    var first = v[prefix.Length..].Split('/')[0];
                    if (first.Length > 0) folders.TryAdd(first, AzureItem.Folder(first));
                }
            }
        }

        return folders.Values.OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
            .Concat(files.OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase))
            .ToList();
    }

    static bool Usable(string name) => name.Length > 0 && name is not "." and not ".." && name.IndexOf('\\') < 0 && name.IndexOf('/') < 0;

    static string? TryUrl(Func<Uri> url)
    {
        try { return url().AbsoluteUri; }
        catch (AzureRequestException) { return null; }
    }

    static AzureItem BlobItem(AccountInfo acct, string container, BlobInfo b, string name) => new()
    {
        Name = name, PSIsContainer = false, Kind = "Blob", Length = b.Length, LastWriteTime = AzureItem.Local(b.LastModifiedUtc),
        ContentType = b.ContentType, AccessTier = b.AccessTier, BlobType = b.BlobType, ETag = b.ETag,
        Url = TryUrl(() => BlobClient.BlobUrl(acct, container, b.Name)),
    };

    // ---- one item

    /// <summary>The item at a path, or null when there is none.</summary>
    public AzureItem? Find(AzurePath p, CancellationToken ct)
    {
        if (p.Level == AzureLevel.Root) return new AzureItem { Name = "Azure", PSIsContainer = true, Kind = "Root" };
        // A connection is known without asking anyone (whether it answers shows when it is listed).
        if (p.IsConnectionRoot) return AzureConnections.Shared.Item(p.Tenant);
        var parent = p.Parent;
        var name = ChildName(p);
        lock (gate)
            if (listings.TryGetValue(Key(parent), out var l) && clock.GetUtcNow() - l.At <= Fresh)
                return Pick(l.Items, name, p.Level);
        try
        {
            // Not the whole root: a missing sign-in must be said here, not hidden behind the connections.
            if (p.Level == AzureLevel.Tenant) return Pick(ListTenants(ct), name, p.Level);
            if (p.Level != AzureLevel.Blob) return Pick(List(parent, ct), name, p.Level);
            return FindBlobPath(p, name, ct);
        }
        catch (AzureRequestException e) when (e.Status == 404 || e.Code == "UnsupportedName") { return null; }
    }

    AzureItem? FindBlobPath(AzurePath p, string name, CancellationToken ct)
    {
        if (IsVirtual(p)) return AzureItem.Folder(name);
        var (tenant, _, acct) = Resolve(p, ct);
        var page = blobs.ListBlobs(acct, tenant.Id, p.Container, p.BlobPrefix, "/", null, ct)
            .FirstOrDefault(pg => pg.Prefixes.Count + pg.Blobs.Count > 0);
        if (page != null) return AzureItem.Folder(name);
        var props = blobs.GetProperties(acct, tenant.Id, p.Container, p.BlobPath, ct);
        if (props == null) return null;
        return props.IsDirectoryMarker ? AzureItem.Folder(name, AzureItem.Local(props.LastModifiedUtc)) : BlobItem(acct, p.Container, props, name);
    }

    static string ChildName(AzurePath p) => p.Level switch
    {
        AzureLevel.Tenant => p.Tenant,
        AzureLevel.Subscription => p.Subscription,
        AzureLevel.Account => p.Account,
        AzureLevel.Container => p.Container,
        _ => p.BlobPath[(p.BlobPath.LastIndexOf('/') + 1)..],
    };

    /// <summary>The child of that name; a folder before a blob of the same name. A tenant or subscription is also
    /// found by its id (<c>Az:\&lt;tenant id&gt;\&lt;subscription id&gt;\…</c>) when no folder has that name.</summary>
    static AzureItem? Pick(IReadOnlyList<AzureItem> items, string name, AzureLevel level)
    {
        var cmp = Comparison(level);
        return items.Where(i => string.Equals(i.Name, name, cmp)).OrderBy(i => i.PSIsContainer ? 0 : 1).FirstOrDefault()
            ?? level switch
            {
                AzureLevel.Tenant => items.FirstOrDefault(i => string.Equals(i.TenantId, name, StringComparison.OrdinalIgnoreCase)),
                AzureLevel.Subscription => items.FirstOrDefault(i => string.Equals(i.SubscriptionId, name, StringComparison.OrdinalIgnoreCase)),
                _ => null,
            };
    }

    /// <summary>Drops a folder's listing (after a write into it), so <see cref="Find"/> asks Azure.</summary>
    public void Forget(AzurePath parent)
    {
        lock (gate) listings.Remove(Key(parent));
    }

    /// <summary>Drops the listings of a path and of every folder above it (after a write or a delete there: a
    /// folder that came or went by it changes its parent's listing too).</summary>
    public void ForgetUp(AzurePath p)
    {
        lock (gate)
        {
            listings.Remove(Key(p));
            for (var q = p; q.Level != AzureLevel.Root; q = q.Parent) listings.Remove(Key(q.Parent));
        }
    }

    // ---- virtual folders

    /// <summary>A folder below a container that exists only here until a blob lands in it.</summary>
    public void AddVirtualFolder(AzurePath p)
    {
        if (p.Level != AzureLevel.Blob) throw new ArgumentException("A virtual folder lies below a container.", nameof(p));
        lock (gate)
        {
            var key = ContainerKey(p);
            if (!virtualFolders.TryGetValue(key, out var set)) virtualFolders[key] = set = new HashSet<string>(StringComparer.Ordinal);
            set.Add(p.BlobPath);
            for (var q = p; q.Level == AzureLevel.Blob; q = q.Parent) listings.Remove(Key(q.Parent));
        }
    }

    /// <summary>Removes the virtual folders at a path and below it (the folder was deleted or renamed).</summary>
    public void RemoveVirtualFolders(AzurePath p)
    {
        lock (gate)
        {
            if (p.Level < AzureLevel.Container) return;
            if (p.Level == AzureLevel.Container) { virtualFolders.Remove(ContainerKey(p)); return; }
            if (virtualFolders.TryGetValue(ContainerKey(p), out var set))
                set.RemoveWhere(v => v == p.BlobPath || v.StartsWith(p.BlobPrefix, StringComparison.Ordinal));
        }
    }

    /// <summary>Whether a virtual folder is at the path or below it.</summary>
    bool IsVirtual(AzurePath p)
    {
        lock (gate)
            return virtualFolders.TryGetValue(ContainerKey(p), out var set) &&
                   set.Any(v => v == p.BlobPath || v.StartsWith(p.BlobPrefix, StringComparison.Ordinal));
    }

    // ---- name → id

    /// <summary>The tenant, subscription and account of a path at an account or below.</summary>
    public (TenantInfo Tenant, SubscriptionInfo Subscription, AccountInfo Account) Resolve(AzurePath p, CancellationToken ct)
    {
        if (p.Level < AzureLevel.Account) throw new ArgumentException("The path does not name a storage account.", nameof(p));
        if (p.IsConnection)
        {
            var (account, tenantId) = AzureConnections.Shared.Account(p.Tenant)
                ?? throw new AzureRequestException(404, "PathNotFound",
                    $"PathNotFound: there is no saved connection \"{p.Tenant}\" of the Windows user {Environment.UserName}.");
            return (new TenantInfo(tenantId, "", ""), new SubscriptionInfo("", "", "", tenantId), account);
        }
        var (tenant, sub) = ResolveSubscription(p, ct);
        var key = tenant.Id + "|" + sub.Id;
        AccountInfo? Lookup()
        {
            lock (gate)
                return accounts.TryGetValue(key, out var list) ? list.FirstOrDefault(a => a.Name.Equals(p.Account, StringComparison.OrdinalIgnoreCase)) : null;
        }
        var acct = Lookup();
        if (acct == null)
        {
            var list = arm.Accounts(tenant.Id, sub.Id, ct);
            lock (gate) accounts[key] = list;
            acct = Lookup() ?? throw NotFound("storage account", p.Account);
        }
        return (tenant, sub, acct);
    }

    /// <summary>Whether the account of a path has a hierarchical namespace: ARM says so, for a connection the Blob
    /// service is asked once. An emulator has none.</summary>
    internal bool IsHierarchical(AzurePath p, AccountInfo account, string tenant, CancellationToken ct)
    {
        if (account.Connection == null) return account.HnsEnabled;
        if (Endpoints.IsLoopback(account.BlobEndpoint)) return false;
        var key = account.BlobEndpoint.AbsoluteUri + "|" + account.Connection;
        lock (gate) if (hierarchical.TryGetValue(key, out var known)) return known;
        var asked = blobs.HasHierarchicalNamespace(account, tenant, p.Scoped ? p.Container : null, ct);
        lock (gate) hierarchical[key] = asked;
        return asked;
    }

    /// <summary>The tenant and subscription of a path at a subscription or below, each by its folder name, else by
    /// its id.</summary>
    public (TenantInfo Tenant, SubscriptionInfo Subscription) ResolveSubscription(AzurePath p, CancellationToken ct)
    {
        if (p.Level < AzureLevel.Subscription) throw new ArgumentException("The path does not name a subscription.", nameof(p));
        var tenant = Tenant(p.Tenant, ct);
        SubscriptionInfo? Lookup()
        {
            lock (gate)
                return subscriptions.TryGetValue(tenant.Id, out var list)
                    ? list.Where(s => s.Folder.Equals(p.Subscription, StringComparison.OrdinalIgnoreCase)).Select(s => s.Sub).FirstOrDefault()
                      ?? list.Where(s => s.Sub.Id.Equals(p.Subscription, StringComparison.OrdinalIgnoreCase)).Select(s => s.Sub).FirstOrDefault()
                    : null;
        }
        var sub = Lookup();
        if (sub == null)
        {
            var named = Folders(arm.Subscriptions(tenant.Id, ct));
            lock (gate) subscriptions[tenant.Id] = named;
            sub = Lookup() ?? throw NotFound("subscription", p.Subscription);
        }
        return (tenant, sub);
    }

    TenantInfo Tenant(string folder, CancellationToken ct)
    {
        TenantInfo? Lookup()
        {
            lock (gate)
                return tenants?.FirstOrDefault(t => TenantFolder(t).Equals(folder, StringComparison.OrdinalIgnoreCase))
                    ?? tenants?.FirstOrDefault(t => t.Id.Equals(folder, StringComparison.OrdinalIgnoreCase));
        }
        var tenant = Lookup();
        if (tenant == null)
        {
            var list = arm.Tenants(ct);
            lock (gate) tenants = list;
            tenant = Lookup() ?? throw NotFound("tenant", folder);
        }
        return tenant;
    }

    static AzureRequestException NotFound(string what, string name) =>
        new(404, "PathNotFound", $"PathNotFound: there is no {what} \"{name}\" on the Az: drive.");
}
