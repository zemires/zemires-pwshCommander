// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.S3.Config;

namespace PwshCommander.S3.Auth;

/// <summary>
/// Credentials per profile, one broker per process (<see cref="Shared"/>), in memory only. Long-term keys are kept
/// until the config changes (its <see cref="AwsConfig.Stamp"/>). Expiring ones: under 10 minutes left a new set is
/// fetched in the background while requests keep the current one; under 2 minutes a request waits for it. When a fetch
/// fails, a credential with more than 15 seconds left is still handed out; without one, the profile fails for 5 seconds
/// without asking again, so a sign-in typed in the terminal is picked up at the next listing.
/// </summary>
public sealed class CredentialBroker
{
    static readonly TimeSpan EarlyRefresh = TimeSpan.FromMinutes(10);
    static readonly TimeSpan BlockingRefresh = TimeSpan.FromMinutes(2);
    static readonly TimeSpan FailureMemory = TimeSpan.FromSeconds(5);
    static readonly TimeSpan StillValid = TimeSpan.FromSeconds(15);

    static readonly Lazy<CredentialBroker> shared = new(() =>
        new CredentialBroker((p, cfg, ct) => Resolver.Shared.Resolve(p, cfg, ct), TimeProvider.System));

    public static CredentialBroker Shared => shared.Value;

    sealed class Entry
    {
        public AwsCredentials? Creds;
        public DateTimeOffset? FailedAt;
        public Exception? LastError;
        public Task<Result>? Inflight;
    }

    sealed record Result(AwsCredentials? Creds, Exception? Error);

    readonly Func<AwsProfile, AwsConfig, CancellationToken, AwsCredentials> resolve;
    readonly TimeProvider clock;
    readonly object gate = new();
    readonly Dictionary<string, Entry> entries = new(StringComparer.Ordinal);

    public CredentialBroker(Func<AwsProfile, AwsConfig, CancellationToken, AwsCredentials> resolve, TimeProvider clock)
    {
        this.resolve = resolve;
        this.clock = clock;
    }

    static string Key(AwsProfile p, AwsConfig cfg) => cfg.Stamp + "|" + p.Name;

    public AwsCredentials Get(AwsProfile p, AwsConfig cfg, CancellationToken ct)
    {
        Task<Result> task;
        var key = Key(p, cfg);
        lock (gate)
        {
            if (!entries.TryGetValue(key, out var e))
            {
                // Entries of an older config stamp are of no use any more.
                foreach (var old in entries.Keys.Where(k => !k.StartsWith(cfg.Stamp + "|", StringComparison.Ordinal)).ToList()) entries.Remove(old);
                entries[key] = e = new Entry();
            }
            var now = clock.GetUtcNow();
            var failing = e.FailedAt is { } at && now - at < FailureMemory;
            if (e.Creds is { } c)
            {
                if (c.Expiration is not { } exp) return c;
                var left = exp - now;
                if (left > EarlyRefresh) return c;
                if (left > BlockingRefresh)
                {
                    if (e.Inflight == null && !failing) e.Inflight = Start(e, p, cfg);
                    return c;
                }
                if (e.Inflight == null && failing && left > StillValid) return c;
            }
            if (e.Inflight == null && failing) throw e.LastError ?? new AwsSignInException(p.Name, $"AWS sign-in for profile {p.Name} failed.");
            task = e.Inflight ??= Start(e, p, cfg);
        }
        task.Wait(ct);
        var r = task.Result;
        if (r.Creds is { } fresh) return fresh;
        lock (gate)
            if (entries.TryGetValue(key, out var e) && e.Creds is { Expiration: { } exp } old && exp - clock.GetUtcNow() > StillValid)
                return old;
        throw r.Error ?? new AwsSignInException(p.Name, $"AWS sign-in for profile {p.Name} failed.");
    }

    /// <summary>Drops a profile's credentials (after AWS called them expired or invalid), so the next request gets new
    /// ones.</summary>
    public void Invalidate(string profileName)
    {
        lock (gate)
            foreach (var (k, e) in entries)
                if (k.EndsWith("|" + profileName, StringComparison.Ordinal)) e.Creds = null;
    }

    /// <summary>The fetch in flight for a profile, if any (tests).</summary>
    internal Task? PendingRefresh(AwsProfile p, AwsConfig cfg)
    {
        lock (gate) return entries.TryGetValue(Key(p, cfg), out var e) ? e.Inflight : null;
    }

    Task<Result> Start(Entry e, AwsProfile p, AwsConfig cfg) =>
        Task.Run(() =>
        {
            Result r;
            try { r = new Result(resolve(p, cfg, CancellationToken.None), null); }
            catch (Exception ex) { r = new Result(null, ex); }
            lock (gate)
            {
                if (r.Creds is { } c) { e.Creds = c; e.FailedAt = null; e.LastError = null; }
                else { e.FailedAt = clock.GetUtcNow(); e.LastError = r.Error; }
                e.Inflight = null;
            }
            return r;
        });
}
