// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using PwshCommander.S3.Auth;

namespace PwshCommander.S3.Rest;

/// <summary>
/// AWS Signature Version 4 (header and query signing). The request URL must already be in canonical form: the path
/// encoded as <see cref="EncodePath"/> does and the query as <see cref="CanonicalQuery"/> builds it, so what is sent is
/// exactly what was signed (requests are built with path canonicalization off). S3 paths are encoded once; other
/// services' canonical paths are the sent path encoded again.
/// </summary>
public static class SigV4
{
    public const string Algorithm = "AWS4-HMAC-SHA256";
    public const string EmptySha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    public const string UnsignedPayload = "UNSIGNED-PAYLOAD";
    public const int MaxPresignSeconds = 604_800;

    public static string Sha256Hex(ReadOnlySpan<byte> data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    static byte[] Hmac(byte[] key, string data) => HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(data));

    /// <summary>RFC 3986 encoding of a string's UTF-8 bytes: unreserved characters stay, everything else is %XX
    /// (upper case). <paramref name="keepSlash"/> keeps <c>/</c> (paths).</summary>
    public static string Encode(string s, bool keepSlash = false)
    {
        var sb = new StringBuilder(s.Length + 8);
        foreach (var b in Encoding.UTF8.GetBytes(s))
        {
            var c = (char)b;
            if (c is >= 'A' and <= 'Z' or >= 'a' and <= 'z' or >= '0' and <= '9' or '-' or '_' or '.' or '~' || (keepSlash && c == '/'))
                sb.Append(c);
            else sb.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
        }
        return sb.ToString();
    }

    /// <summary>A path as sent: each segment encoded, the slashes kept.</summary>
    public static string EncodePath(string path) => Encode(path, keepSlash: true);

    /// <summary>The canonical query (also the query that is sent): names and values encoded, sorted by name then
    /// value; a flag without a value is <c>name=</c>.</summary>
    public static string CanonicalQuery(IEnumerable<KeyValuePair<string, string?>> query) =>
        string.Join('&', query.Select(q => (k: Encode(q.Key), v: Encode(q.Value ?? "")))
            .OrderBy(q => q.k, StringComparer.Ordinal).ThenBy(q => q.v, StringComparer.Ordinal)
            .Select(q => q.k + "=" + q.v));

    /// <summary>The canonical URI of a sent (already encoded) path: as it is for S3, encoded again for the rest.</summary>
    public static string CanonicalUri(string sentPath, bool s3)
    {
        var path = string.IsNullOrEmpty(sentPath) ? "/" : sentPath;
        return s3 ? path : Encode(path, keepSlash: true);
    }

    /// <summary>The Host header value of a URL (the port only when it is not the scheme's default).</summary>
    public static string HostOf(Uri url) => url.IsDefaultPort ? url.Host : $"{url.Host}:{url.Port}";

    static string Date(DateTimeOffset now) => now.UtcDateTime.ToString("yyyyMMdd", CultureInfo.InvariantCulture);
    static string Stamp(DateTimeOffset now) => now.UtcDateTime.ToString("yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture);

    static byte[] SigningKey(string secret, string date, string region, string service)
    {
        var k = Hmac(Encoding.UTF8.GetBytes("AWS4" + secret), date);
        k = Hmac(k, region);
        k = Hmac(k, service);
        return Hmac(k, "aws4_request");
    }

    /// <summary>Header value as signed: trimmed, runs of spaces made one.</summary>
    static string Trim(string v)
    {
        var sb = new StringBuilder(v.Length);
        var space = false;
        foreach (var c in v.Trim())
        {
            if (c == ' ') { if (!space) sb.Append(' '); space = true; }
            else { sb.Append(c); space = false; }
        }
        return sb.ToString();
    }

    /// <summary>The parts of a signature, exposed for the tests.</summary>
    internal sealed record Signed(string CanonicalRequest, string StringToSign, string Signature, string SignedHeaders);

    internal static Signed Compute(string method, Uri url, IReadOnlyDictionary<string, string> headers, string payloadHash,
        AwsCredentials creds, string region, string service, DateTimeOffset now, bool s3)
    {
        var lower = headers.ToDictionary(h => h.Key.ToLowerInvariant(), h => Trim(h.Value));
        var names = lower.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList();
        var signedHeaders = string.Join(';', names);
        var query = url.Query.Length > 1 ? Canonicalize(url.Query[1..]) : "";
        var canonical = string.Join('\n',
            method,
            CanonicalUri(url.AbsolutePath, s3),
            query,
            string.Concat(names.Select(n => n + ":" + lower[n] + "\n")),
            signedHeaders,
            payloadHash);
        var scope = $"{Date(now)}/{region}/{service}/aws4_request";
        var toSign = string.Join('\n', Algorithm, Stamp(now), scope, Sha256Hex(Encoding.UTF8.GetBytes(canonical)));
        var signature = Convert.ToHexString(HMACSHA256.HashData(SigningKey(creds.SecretAccessKey, Date(now), region, service),
            Encoding.UTF8.GetBytes(toSign))).ToLowerInvariant();
        return new Signed(canonical, toSign, signature, signedHeaders);
    }

    /// <summary>A query as sent, canonicalized again (sorted; anything not yet encoded is encoded): a query built with
    /// <see cref="CanonicalQuery"/> comes back unchanged.</summary>
    static string Canonicalize(string query) =>
        CanonicalQuery(query.Split('&', StringSplitOptions.RemoveEmptyEntries).Select(p =>
        {
            var i = p.IndexOf('=');
            var k = Uri.UnescapeDataString(i < 0 ? p : p[..i]);
            var v = i < 0 ? "" : Uri.UnescapeDataString(p[(i + 1)..]);
            return new KeyValuePair<string, string?>(k, v);
        }));

    /// <summary>
    /// Signs a request in place: adds <c>x-amz-date</c>, <c>x-amz-content-sha256</c> (S3), <c>x-amz-security-token</c>
    /// (temporary credentials) and <c>Authorization</c>. Signed: <c>host</c> and the given <paramref name="headers"/>
    /// (lower-case names; the caller puts the same values on the request).
    /// </summary>
    public static void Sign(HttpRequestMessage req, Dictionary<string, string> headers, AwsCredentials creds, string region,
        string service, string payloadHash, DateTimeOffset now)
    {
        var url = req.RequestUri ?? throw new ArgumentException("The request has no URL.", nameof(req));
        var s3 = service == "s3";
        headers["host"] = HostOf(url);
        headers["x-amz-date"] = Stamp(now);
        if (s3) headers["x-amz-content-sha256"] = payloadHash;
        if (!string.IsNullOrEmpty(creds.SessionToken)) headers["x-amz-security-token"] = creds.SessionToken;
        var sig = Compute(req.Method.Method, url, headers, payloadHash, creds, region, service, now, s3);
        req.Headers.TryAddWithoutValidation("x-amz-date", headers["x-amz-date"]);
        if (s3) req.Headers.TryAddWithoutValidation("x-amz-content-sha256", payloadHash);
        if (!string.IsNullOrEmpty(creds.SessionToken)) req.Headers.TryAddWithoutValidation("x-amz-security-token", creds.SessionToken);
        req.Headers.TryAddWithoutValidation("Authorization",
            $"{Algorithm} Credential={creds.AccessKeyId}/{Date(now)}/{region}/{service}/aws4_request, SignedHeaders={sig.SignedHeaders}, Signature={sig.Signature}");
    }

    /// <summary>A presigned URL (query signing, <c>UNSIGNED-PAYLOAD</c>, only <c>host</c> signed) valid for
    /// <paramref name="expires"/> (1 s to 7 days). <paramref name="url"/> is the object's URL without a query.</summary>
    public static Uri Presign(Uri url, string method, AwsCredentials creds, string region, TimeSpan expires, DateTimeOffset now,
        string service = "s3")
    {
        var seconds = (int)Math.Clamp(Math.Ceiling(expires.TotalSeconds), 1, MaxPresignSeconds);
        var query = new List<KeyValuePair<string, string?>>
        {
            new("X-Amz-Algorithm", Algorithm),
            new("X-Amz-Credential", $"{creds.AccessKeyId}/{Date(now)}/{region}/{service}/aws4_request"),
            new("X-Amz-Date", Stamp(now)),
            new("X-Amz-Expires", seconds.ToString(CultureInfo.InvariantCulture)),
            new("X-Amz-SignedHeaders", "host"),
        };
        if (!string.IsNullOrEmpty(creds.SessionToken)) query.Add(new("X-Amz-Security-Token", creds.SessionToken));
        var unsigned = new Uri(url.GetLeftPart(UriPartial.Path) + "?" + CanonicalQuery(query), new UriCreationOptions { DangerousDisablePathAndQueryCanonicalization = true });
        var headers = new Dictionary<string, string> { ["host"] = HostOf(unsigned) };
        var sig = Compute(method, unsigned, headers, UnsignedPayload, creds, region, service, now, service == "s3");
        return new Uri(unsigned.AbsoluteUri + "&X-Amz-Signature=" + sig.Signature, new UriCreationOptions { DangerousDisablePathAndQueryCanonicalization = true });
    }
}
