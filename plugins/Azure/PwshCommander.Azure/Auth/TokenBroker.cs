// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Azure.Rest;

namespace PwshCommander.Azure.Auth;

/// <summary>Access tokens per (tenant, resource), one broker per process (<see cref="Shared"/>).
/// Sources are tried in order, the one that worked last first. Under 10 minutes left a token is refreshed in the
/// background while requests keep it; under 2 minutes a request waits for the new one. When every source fails,
/// a token with more than 15 seconds left is still handed out; without one, that key fails for 5 seconds without
/// asking again (<see cref="AzureSignInException"/>).</summary>
public sealed class TokenBroker
{
    static readonly TimeSpan EarlyRefresh = TimeSpan.FromMinutes(10);
    static readonly TimeSpan BlockingRefresh = TimeSpan.FromMinutes(2);
    static readonly TimeSpan FailureMemory = TimeSpan.FromSeconds(5);
    /// <summary>A token with more life than this is handed out even when its refresh failed.</summary>
    static readonly TimeSpan StillValid = TimeSpan.FromSeconds(15);

    static readonly Lazy<TokenBroker> shared = new(() => new TokenBroker(SourcesFor(Endpoints.Environment()), TimeProvider.System));

    /// <summary>The process's broker: the test token alone in test mode (none when it is unset), else Az then the CLI.</summary>
    public static TokenBroker Shared => shared.Value;

    internal static IReadOnlyList<ITokenSource> SourcesFor(IReadOnlyDictionary<string, string?> env)
    {
        var e = Endpoints.From(env);
        if (e.TestMode)
            return e.TestToken is { } token ? new ITokenSource[] { new TestTokenSource(token) } : Array.Empty<ITokenSource>();
        return new ITokenSource[] { new AzHelperSource(), new AzCliSource() };
    }

    sealed class Entry
    {
        public AzureToken? Token;
        public DateTimeOffset? FailedAt;
        public Task<Result>? Inflight;
    }

    /// <summary>The outcome of one fetch; a task never faults, so nothing goes unobserved.</summary>
    sealed record Result(AzureToken? Token, Exception? Error);

    readonly IReadOnlyList<ITokenSource> sources;
    readonly TimeProvider clock;
    readonly object gate = new();
    readonly Dictionary<(string tenant, string resource), Entry> entries = new();
    volatile int preferred;

    public TokenBroker(IReadOnlyList<ITokenSource> sources, TimeProvider clock)
    {
        this.sources = sources;
        this.clock = clock;
    }

    static (string, string) Key(string? tenantId, string resource) =>
        (string.IsNullOrEmpty(tenantId) ? "" : tenantId.ToLowerInvariant(), resource.ToLowerInvariant());

    static string Label(string? tenantId) => string.IsNullOrEmpty(tenantId) ? "home" : tenantId;

    public string GetToken(string? tenantId, string resource, CancellationToken ct)
    {
        Task<Result> task;
        lock (gate)
        {
            var key = Key(tenantId, resource);
            if (!entries.TryGetValue(key, out var e)) entries[key] = e = new Entry();
            var now = clock.GetUtcNow();
            var failing = e.FailedAt is { } at && now - at < FailureMemory;
            if (e.Token is { } t)
            {
                var left = t.ExpiresOn - now;
                if (left > EarlyRefresh) return t.Value;
                if (left > BlockingRefresh)
                {
                    if (e.Inflight == null && !failing) e.Inflight = Start(key, e, tenantId, resource);
                    return t.Value;
                }
                // A refresh failed a moment ago: the token still works for now.
                if (e.Inflight == null && failing && left > StillValid) return t.Value;
            }
            if (e.Inflight == null && failing) throw new AzureSignInException(Label(tenantId));
            task = e.Inflight ??= Start(key, e, tenantId, resource);
        }
        task.Wait(ct);
        var r = task.Result;
        if (r.Token is { } token) return token.Value;
        // The refresh failed, but a token that has life left is still good.
        lock (gate)
            if (entries.TryGetValue(Key(tenantId, resource), out var e) && e.Token is { } old && old.ExpiresOn - clock.GetUtcNow() > StillValid)
                return old.Value;
        throw r.Error ?? new AzureSignInException(Label(tenantId));
    }

    /// <summary>Drops the token (after a 401), so the next request gets a new one.</summary>
    public void Invalidate(string? tenantId, string resource)
    {
        lock (gate)
            if (entries.TryGetValue(Key(tenantId, resource), out var e)) e.Token = null;
    }

    /// <summary>The fetch in flight for the key, if any (tests).</summary>
    internal Task? PendingRefresh(string? tenantId, string resource)
    {
        lock (gate) return entries.TryGetValue(Key(tenantId, resource), out var e) ? e.Inflight : null;
    }

    Task<Result> Start((string, string) key, Entry e, string? tenantId, string resource) =>
        Task.Run(() =>
        {
            Result r;
            try { r = new Result(Fetch(tenantId, resource), null); }
            catch (Exception ex) { r = new Result(null, ex); }
            lock (gate)
            {
                if (r.Token is { } t) { e.Token = t; e.FailedAt = null; }
                else e.FailedAt = clock.GetUtcNow();
                e.Inflight = null;
            }
            return r;
        });

    AzureToken Fetch(string? tenantId, string resource)
    {
        var reasons = new List<string>();
        var noContext = false;
        var first = preferred;
        for (var n = 0; n < sources.Count; n++)
        {
            var i = (first + n) % sources.Count;
            var source = sources[i];
            try
            {
                var token = source.Get(string.IsNullOrEmpty(tenantId) ? null : tenantId, resource, CancellationToken.None);
                preferred = i;
                return token;
            }
            catch (Exception ex)
            {
                reasons.Add($"{source.Name}: {ex.Message}");
                if (ex is TokenUnavailableException { NoContext: true }) noContext = true;
            }
        }
        throw new AzureSignInException(Label(tenantId), noContext) { Reasons = reasons };
    }
}
