// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.S3.Config;
using PwshCommander.S3.Rest;

namespace PwshCommander.S3;

/// <summary>
/// What the S3: drive shows, one catalog per process (<see cref="Shared"/>; thread-safe, no lock held during a request).
/// <list type="bullet">
/// <item>The root lists the profiles of the shared config: no network, no credentials.</item>
/// <item>A profile lists ListBuckets' buckets plus the ones remembered for it (<see cref="RememberedBuckets"/>);
/// a bucket opened by path that ListBuckets did not return is remembered.</item>
/// <item>Below a bucket: ListObjectsV2 with <c>/</c> as delimiter. A folder's own <c>folder/</c> marker object is not a
/// file; objects whose names no path can address are left out (with a warning, or <c>skipped</c>).</item>
/// <item><see cref="List"/> always asks S3; <see cref="Find"/> answers from the parent's listing when it is at most
/// <see cref="Fresh"/> old.</item>
/// </list>
/// A path that names both an object and a folder (<c>a</c> next to <c>a/x</c>) is the folder for <see cref="Find"/>.
/// </summary>
public sealed class S3Catalog
{
    public static readonly TimeSpan Fresh = TimeSpan.FromSeconds(5);

    static readonly Lazy<S3Catalog> shared = new(() =>
        new S3Catalog(S3Client.Shared, RememberedBuckets.Shared, TimeProvider.System, () => AwsConfig.Current));

    public static S3Catalog Shared => shared.Value;

    readonly S3Client client;
    readonly RememberedBuckets remembered;
    readonly TimeProvider clock;
    readonly Func<AwsConfig> config;
    readonly object gate = new();
    readonly Dictionary<string, (DateTimeOffset At, IReadOnlyList<S3Item> Items)> listings = new(StringComparer.Ordinal);
    /// <summary>The buckets ListBuckets last returned per profile (none when it was refused).</summary>
    readonly Dictionary<string, HashSet<string>> listed = new(StringComparer.Ordinal);

    public S3Catalog(S3Client client, RememberedBuckets remembered, TimeProvider clock, Func<AwsConfig> config)
    {
        this.client = client;
        this.remembered = remembered;
        this.clock = clock;
        this.config = config;
    }

    public S3Client Client => client;
    public RememberedBuckets Remembered => remembered;
    public AwsConfig Config => config();

    static string Key(S3Path p) => $"{p.Profile.ToLowerInvariant()}\\{p.Bucket}\\{p.Key}";

    /// <summary>The profile shown under that folder, or a "does not exist" error.</summary>
    public AwsProfile Profile(string display) =>
        config().Find(display) ?? throw new S3Exception(404, "NoSuchProfile", $"NoSuchProfile: there is no AWS profile \"{display}\" (~/.aws/config, ~/.aws/credentials).");

    // ---- listings

    /// <summary>The children of a folder, always from S3 (the root from the config). Children whose names a path
    /// cannot address are left out, with one <paramref name="warn"/> per listing; when <paramref name="skipped"/> is
    /// given, it gets their number instead (and may throw: the listing then fails).</summary>
    public IReadOnlyList<S3Item> List(S3Path p, CancellationToken ct, Action<string>? warn = null, Action<int>? skipped = null)
    {
        IReadOnlyList<S3Item> items = p.Level switch
        {
            S3Level.Root => ListProfiles(),
            S3Level.Profile => ListBuckets(p, ct, warn),
            _ => ListFolder(p, ct, warn, skipped),
        };
        lock (gate) listings[Key(p)] = (clock.GetUtcNow(), items);
        return items;
    }

    public const string NoProfileMessage =
        "No AWS profile found. Run aws configure sso, aws login or aws configure (or set AWS_ACCESS_KEY_ID), then Ctrl+R.";

    IReadOnlyList<S3Item> ListProfiles()
    {
        var cfg = config();
        if (cfg.Profiles.Count == 0) throw new S3Exception(404, "NoProfile", NoProfileMessage);
        var def = cfg.DefaultProfile ?? "default";
        return cfg.Profiles.Select(pr => ProfileItem(pr, def)).ToList();
    }

    static S3Item ProfileItem(AwsProfile pr, string defaultName) => new()
    {
        Name = pr.DisplayName, Profile = pr.Name, PSIsContainer = true, Kind = "Profile", CredentialKind = pr.KindText, Region = pr.Region,
        Endpoint = pr.EndpointUrl?.GetLeftPart(UriPartial.Path).TrimEnd('/'), IsDefault = pr.Name == defaultName,
    };

    IReadOnlyList<S3Item> ListBuckets(S3Path p, CancellationToken ct, Action<string>? warn)
    {
        var profile = Profile(p.Profile);
        var items = new Dictionary<string, S3Item>(StringComparer.Ordinal);
        try
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (var b in client.ListBuckets(profile, ct))
            {
                names.Add(b.Name);
                items[b.Name] = BucketItem(profile, b.Name, b.Region, b.CreationDateUtc, false);
            }
            lock (gate) listed[profile.Name] = names;
        }
        catch (S3Exception e) when (e.Status == 403)
        {
            lock (gate) listed.Remove(profile.Name);
            if (remembered.For(profile.Name).Count == 0)
                throw new S3Exception(403, e.Code,
                    $"AccessDenied: profile {profile.Name} cannot list buckets (s3:ListAllMyBuckets). Open one by path: cd S3:\\{p.Profile}\\<bucket>");
            warn?.Invoke($"Profile {profile.Name} cannot list buckets (s3:ListAllMyBuckets): only the buckets opened by path are shown.");
        }
        foreach (var r in remembered.For(profile.Name))
        {
            if (items.ContainsKey(r.Name)) continue;
            if (r.Region != null) BucketRegions.Set(profile, r.Name, r.Region);
            items[r.Name] = BucketItem(profile, r.Name, r.Region, default, true);
        }
        return items.Values.OrderBy(i => i.Name, StringComparer.Ordinal).ToList();
    }

    static S3Item BucketItem(AwsProfile profile, string name, string? region, DateTime created, bool remembered) => new()
    {
        Name = name, PSIsContainer = true, Kind = "Bucket", Region = region ?? BucketRegions.Get(profile, name),
        CreationDate = S3Item.Local(created), LastWriteTime = S3Item.Local(created), Remembered = remembered, Bucket = name,
        Uri = $"s3://{name}",
    };

    IReadOnlyList<S3Item> ListFolder(S3Path p, CancellationToken ct, Action<string>? warn, Action<int>? onSkipped)
    {
        var profile = Profile(p.Profile);
        var prefix = p.KeyPrefix;
        var folders = new Dictionary<string, S3Item>(StringComparer.Ordinal);
        var files = new List<S3Item>();
        var skipped = 0;
        foreach (var page in client.ListObjects(profile, p.Bucket, prefix, "/", ct))
        {
            foreach (var pre in page.Prefixes)
            {
                var name = pre.StartsWith(prefix, StringComparison.Ordinal) ? pre[prefix.Length..] : "";
                name = name.EndsWith('/') ? name[..^1] : name;
                if (!S3Path.Addressable(name)) { skipped++; continue; }
                folders.TryAdd(name, S3Item.Folder(name));
            }
            foreach (var o in page.Objects)
            {
                var name = o.Key.StartsWith(prefix, StringComparison.Ordinal) ? o.Key[prefix.Length..] : "";
                // The folder's own marker (the console's "Create folder"): the folder itself, not a file in it.
                if (name.Length == 0 && prefix.Length > 0 && o.Size == 0) continue;
                if (!S3Path.Addressable(name)) { skipped++; continue; }
                files.Add(ObjectItem(profile, p.Bucket, o, name));
            }
        }
        if (skipped > 0 && onSkipped != null) onSkipped(skipped);
        else if (skipped > 0)
            warn?.Invoke($"{skipped} object(s) in {p.Display} have names an S3: path cannot address (empty, \".\", \"..\", with \"\\\" or \"//\") and are not shown.");
        return folders.Values.OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
            .Concat(files.OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase))
            .ToList();
    }

    S3Item ObjectItem(AwsProfile profile, string bucket, ObjectInfo o, string name) => new()
    {
        Name = name, PSIsContainer = false, Kind = "Object", Length = o.Size, LastWriteTime = S3Item.Local(o.LastModifiedUtc),
        StorageClass = o.StorageClass ?? "STANDARD", ETag = o.ETag, Bucket = bucket, Key = o.Key, Uri = $"s3://{bucket}/{o.Key}",
        Url = TryUrl(profile, bucket, o.Key),
    };

    string? TryUrl(AwsProfile profile, string bucket, string key)
    {
        try { return Endpoints.ObjectUrl(profile, bucket, BucketRegions.For(profile, bucket), key, client.Http.TestUrl); }
        catch (S3Exception) { return null; }
    }

    // ---- one item

    /// <summary>The item at a path, or null when there is none.</summary>
    public S3Item? Find(S3Path p, CancellationToken ct)
    {
        switch (p.Level)
        {
            case S3Level.Root:
                return new S3Item { Name = "S3", PSIsContainer = true, Kind = "Root" };
            case S3Level.Profile:
                var cfg = config();
                return cfg.Find(p.Profile) is { } pr ? ProfileItem(pr, cfg.DefaultProfile ?? "default") : null;
        }
        lock (gate)
            if (listings.TryGetValue(Key(p.Parent), out var l) && clock.GetUtcNow() - l.At <= Fresh)
            {
                // A bucket the listing does not show may still open by path (it is then remembered).
                var hit = Pick(l.Items, p.Name);
                if (hit != null || p.Level == S3Level.Key) return hit;
            }
        try
        {
            return p.Level == S3Level.Bucket ? FindBucket(p, ct) : FindKey(p, ct);
        }
        catch (S3Exception e) when (e.Status == 404 && e.Code != "NoSuchProfile") { return null; }
    }

    S3Item? FindBucket(S3Path p, CancellationToken ct)
    {
        var profile = Profile(p.Profile);
        try
        {
            if (Pick(List(p.Parent, ct), p.Bucket) is { } listedItem) return listedItem;
        }
        catch (S3Exception e) when (e.Status == 403) { }
        var access = client.HeadBucket(profile, p.Bucket, ct);
        if (access == BucketAccess.Missing) return null;
        if (access == BucketAccess.Exists)
        {
            bool wasListed;
            lock (gate) wasListed = listed.TryGetValue(profile.Name, out var set) && set.Contains(p.Bucket);
            if (!wasListed)
            {
                remembered.Add(profile.Name, p.Bucket, BucketRegions.Get(profile, p.Bucket));
                Forget(p.Parent);
            }
        }
        return BucketItem(profile, p.Bucket, BucketRegions.Get(profile, p.Bucket), default, access == BucketAccess.Exists);
    }

    S3Item? FindKey(S3Path p, CancellationToken ct)
    {
        var profile = Profile(p.Profile);
        var page = client.ListObjects(profile, p.Bucket, p.KeyPrefix, "/", ct, maxKeys: 1).FirstOrDefault();
        if (page != null && page.Prefixes.Count + page.Objects.Count > 0) return S3Item.Folder(p.Name);
        var head = client.HeadObject(profile, p.Bucket, p.Key, ct);
        return head == null ? null : ObjectItem(profile, p.Bucket, head, p.Name);
    }

    /// <summary>The child of that name (exact, else ignoring case for profiles); a folder before an object.</summary>
    static S3Item? Pick(IReadOnlyList<S3Item> items, string name) =>
        items.Where(i => string.Equals(i.Name, name, StringComparison.Ordinal)).OrderBy(i => i.PSIsContainer ? 0 : 1).FirstOrDefault();

    /// <summary>Drops a folder's listing, so <see cref="Find"/> asks S3.</summary>
    public void Forget(S3Path folder)
    {
        lock (gate) listings.Remove(Key(folder));
    }

    /// <summary>Drops the listings of a path and of every folder above it (after a write or a delete there).</summary>
    public void ForgetUp(S3Path p)
    {
        lock (gate)
        {
            listings.Remove(Key(p));
            for (var q = p; q.Level != S3Level.Root; q = q.Parent) listings.Remove(Key(q.Parent));
        }
    }

    /// <summary>Forgets the remembered bucket at a drive path (<c>S3:\profile\bucket</c>); false when it was not
    /// remembered.</summary>
    public static bool ForgetBucketAt(string path)
    {
        var p = S3Path.Parse(S3Provider.Normalize(path));
        if (p.Level != S3Level.Bucket) throw new ArgumentException($"Not a bucket: {path}");
        return Shared.ForgetBucket(p);
    }

    /// <summary>Forgets a remembered bucket; false when it was not remembered.</summary>
    public bool ForgetBucket(S3Path p)
    {
        var profile = Profile(p.Profile);
        var removed = remembered.Remove(profile.Name, p.Bucket);
        Forget(p.Parent);
        return removed;
    }
}
