// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace PwshCommander.Azure.Auth;

/// <summary>
/// How requests of a saved connection or the local emulator are authorized: Shared Key, a SAS, or nothing (anonymous).
/// An account without one uses the Entra token of its tenant. Never print a credential: <see cref="ToString"/> and
/// every message name the connection only.
/// </summary>
public abstract class StorageCredential
{
    private protected StorageCredential(string connection) => Connection = connection;

    /// <summary>The connection's folder name (<c>#backup</c>), for messages.</summary>
    public string Connection { get; }

    /// <summary>Authorizes a request that is otherwise complete (called for each send).</summary>
    public abstract void Apply(HttpRequestMessage request);

    /// <summary>What to add to the message of a refused request, or null.</summary>
    public virtual string? Hint(int status, string? code) => null;

    /// <summary>The whole message when nothing answers, or null for the general one.</summary>
    public virtual string? Unreachable => null;

    public override string ToString() => $"{GetType().Name} ({Connection})";

    protected static bool Refused(int status) => status is 401 or 403;
}

/// <summary>Anonymous access to a public container.</summary>
internal sealed class AnonymousCredential(string connection) : StorageCredential(connection)
{
    public override void Apply(HttpRequestMessage request) { }

    public override string? Hint(int status, string? code) =>
        Refused(status) || status == 409 || code is "ResourceNotFound" or "ContainerNotFound"
            ? $" {Connection} uses anonymous access: the container must allow public access with listing, and it can only be read."
            : null;
}

/// <summary>A shared access signature, added to the query exactly as it was given.</summary>
internal sealed class SasCredential(string connection, string query, TimeProvider? clock = null) : StorageCredential(connection)
{
    public string Query { get; } = query;

    public override void Apply(HttpRequestMessage request) => request.RequestUri = AddTo(request.RequestUri!);

    public Uri AddTo(Uri url)
    {
        var text = url.AbsoluteUri;
        return new Uri(text + (url.Query.Length == 0 ? "?" : "&") + Query);
    }

    public override string? Hint(int status, string? code)
    {
        if (!Refused(status)) return null;
        var sas = SasInfo.Parse(Query);
        if (sas.Expires is { } at && at <= (clock ?? TimeProvider.System).GetUtcNow())
            return $" The SAS of {Connection} expired on {at.ToLocalTime().ToString("g", CultureInfo.CurrentCulture)}: add the connection again with a new one.";
        var has = sas.Permissions is { Length: > 0 } p ? $" (it has: {p})" : "";
        return code is "AuthorizationPermissionMismatch" or "AuthorizationResourceTypeMismatch" or "AuthorizationServiceMismatch"
            ? $" The SAS of {Connection} does not allow this{has}."
            : $" The SAS of {Connection} was refused{has}.";
    }
}

/// <summary>The parts of a SAS that can be told without the key. Never holds the signature.</summary>
internal sealed record SasInfo(bool Signed, DateTimeOffset? Expires, string? Permissions, string? Resource, string? Services, string? ResourceTypes, bool Policy)
{
    public bool IsAccountSas => Services != null;

    public static SasInfo Parse(string query)
    {
        var q = Parameters(query);
        string? At(string name) => q.FirstOrDefault(p => p.Name.Equals(name, StringComparison.OrdinalIgnoreCase)).Value;
        DateTimeOffset? expires = DateTimeOffset.TryParse(At("se"), CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var t) ? t : null;
        return new SasInfo(!string.IsNullOrEmpty(At("sig")), expires, At("sp"), At("sr"), At("ss"), At("srt"), !string.IsNullOrEmpty(At("si")));
    }

    /// <summary>The parameters of a query, with their text as given.</summary>
    public static List<(string Name, string Value, string Raw)> Parameters(string query) =>
        query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries).Select(raw =>
        {
            var i = raw.IndexOf('=');
            return i < 0 ? (raw, "", raw) : (raw[..i], Uri.UnescapeDataString(raw[(i + 1)..]), raw);
        }).ToList();
}

/// <summary>Shared Key authorization of the Blob service (service version 2015-02-21 and later).</summary>
internal sealed class SharedKeyCredential : StorageCredential
{
    readonly string account;
    readonly byte[] key;
    readonly int? emulatorPort;
    readonly TimeProvider clock;

    public SharedKeyCredential(string connection, string account, string key, int? emulatorPort = null, TimeProvider? clock = null) : base(connection)
    {
        this.account = account;
        this.key = Convert.FromBase64String(key);
        this.emulatorPort = emulatorPort;
        this.clock = clock ?? TimeProvider.System;
    }

    public override void Apply(HttpRequestMessage request)
    {
        request.Headers.Remove("x-ms-date");
        request.Headers.TryAddWithoutValidation("x-ms-date", clock.GetUtcNow().ToString("R", CultureInfo.InvariantCulture));
        var signature = Convert.ToBase64String(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(StringToSign(request, account))));
        request.Headers.Remove("Authorization");
        request.Headers.TryAddWithoutValidation("Authorization", $"SharedKey {account}:{signature}");
    }

    internal static string StringToSign(HttpRequestMessage request, string account)
    {
        var content = request.Content?.Headers;
        string Header(string name) => request.Headers.TryGetValues(name, out var v) ? string.Join(",", v) : "";
        var length = content?.ContentLength ?? 0;
        var s = new StringBuilder();
        foreach (var line in new[]
                 {
                     request.Method.Method,
                     content == null ? "" : string.Join(",", content.ContentEncoding),
                     content == null ? "" : string.Join(",", content.ContentLanguage),
                     length == 0 ? "" : length.ToString(CultureInfo.InvariantCulture),
                     content?.ContentMD5 is { } md5 ? Convert.ToBase64String(md5) : "",
                     content?.ContentType?.ToString() ?? "",
                     "", // Date: x-ms-date is used instead
                     Header("If-Modified-Since"), Header("If-Match"), Header("If-None-Match"), Header("If-Unmodified-Since"),
                     Header("Range"),
                 })
            s.Append(line).Append('\n');
        foreach (var h in request.Headers
                     .Where(h => h.Key.StartsWith("x-ms-", StringComparison.OrdinalIgnoreCase))
                     .Select(h => (Name: h.Key.ToLowerInvariant(), Value: string.Join(",", h.Value.Select(v => v.Trim()))))
                     .OrderBy(h => h.Name, StringComparer.Ordinal))
            s.Append(h.Name).Append(':').Append(h.Value).Append('\n');
        // The account, then the path as sent: with the emulator the path starts with the account's name too.
        var uri = request.RequestUri!;
        s.Append('/').Append(account).Append(uri.AbsolutePath);
        foreach (var p in SasInfo.Parameters(uri.Query)
                     .GroupBy(p => Uri.UnescapeDataString(p.Name).ToLowerInvariant())
                     .OrderBy(g => g.Key, StringComparer.Ordinal))
            s.Append('\n').Append(p.Key).Append(':').Append(string.Join(",", p.Select(v => v.Value).Order(StringComparer.Ordinal)));
        return s.ToString();
    }

    public override string? Hint(int status, string? code)
    {
        if (emulatorPort != null)
            return status == 400 && code == "InvalidHeaderValue"
                ? " The emulator may be too old: Azurite 3.33 or later is needed (or start it with --skipApiVersionCheck)."
                : null;
        return Refused(status)
            ? $" The account key of {Connection} was refused: it may have been renewed, or the account does not allow access with keys."
            : null;
    }

    public override string? Unreachable => emulatorPort is { } port
        ? $"The storage emulator does not answer on 127.0.0.1:{port}: start Azurite, then Ctrl+R."
        : null;
}
