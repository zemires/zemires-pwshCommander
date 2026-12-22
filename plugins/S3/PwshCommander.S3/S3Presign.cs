// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.S3.Rest;

namespace PwshCommander.S3;

/// <summary>
/// Presigned GET URLs for objects, made locally (no request): <c>[PwshCommander.S3.S3Presign]::Url('S3:\p\b\key', 3600)</c>.
/// A URL signed with temporary credentials (SSO, aws login, roles) stops working when they expire, whatever the
/// expiry asked for: <see cref="Validity"/> says how long it really holds.
/// </summary>
public static class S3Presign
{
    /// <summary>A path as the S3: drive shows it (<c>S3:\profile\bucket\key</c>, also <c>…S3::</c>) or a provider path.</summary>
    static S3Path ParsePath(string path)
    {
        var p = S3Path.Parse(S3Provider.Normalize(path));
        if (p.Level != S3Level.Key) throw new ArgumentException($"Not an object: {path}");
        return p;
    }

    public static string Url(string path, int seconds)
    {
        if (seconds < 1 || seconds > SigV4.MaxPresignSeconds)
            throw new ArgumentOutOfRangeException(nameof(seconds), "Between 1 second and 7 days (604800 seconds).");
        var p = ParsePath(path);
        var catalog = S3Catalog.Shared;
        var profile = catalog.Profile(p.Profile);
        var http = catalog.Client.Http;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var creds = http.Credentials(profile, cts.Token);
        var region = BucketRegions.For(profile, p.Bucket);
        var url = Endpoints.ObjectUrl(profile, p.Bucket, region, p.Key, http.TestUrl);
        return SigV4.Presign(AwsHttp.Exact(url), "GET", creds, region, TimeSpan.FromSeconds(seconds), http.Now).AbsoluteUri;
    }

    /// <summary>How many seconds a URL asked for that long really holds (the credentials may expire sooner).</summary>
    public static int Validity(string path, int seconds)
    {
        var p = ParsePath(path);
        var catalog = S3Catalog.Shared;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var creds = catalog.Client.Http.Credentials(catalog.Profile(p.Profile), cts.Token);
        if (creds.Expiration is not { } exp) return seconds;
        return (int)Math.Clamp((exp - catalog.Client.Http.Now).TotalSeconds, 0, seconds);
    }
}
