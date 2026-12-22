// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.S3.Config;

namespace PwshCommander.S3.Rest;

/// <summary>
/// Where requests go. S3: virtual-hosted <c>https://&lt;bucket&gt;.s3.&lt;region&gt;.amazonaws.com/&lt;key&gt;</c>, path style
/// (<c>https://s3.&lt;region&gt;.amazonaws.com/&lt;bucket&gt;/&lt;key&gt;</c>) for bucket names with a dot (the TLS wildcard
/// does not cover them) and for a profile's <c>endpoint_url</c> unless its <c>addressing_style</c> is virtual. STS is
/// regional, the SSO portal is <c>portal.sso.&lt;region&gt;.amazonaws.com</c>.
/// <para>Test override, honoured only on loopback: <c>PWSHCMD_AWS_TEST_URL</c> replaces AWS itself (S3 at its root in
/// path style, STS under <c>/__sts/</c>, the SSO portal under <c>/__sso/</c>).</para>
/// </summary>
public static class Endpoints
{
    public const string DefaultRegion = "us-east-1";

    static readonly Lazy<Uri?> testUrl = new(() => TestUrlFrom(Environment.GetEnvironmentVariable("PWSHCMD_AWS_TEST_URL")));

    public static Uri? TestUrl => testUrl.Value;

    internal static Uri? TestUrlFrom(string? value)
    {
        if (string.IsNullOrWhiteSpace(value) || !Uri.TryCreate(value.Trim(), UriKind.Absolute, out var uri)) return null;
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return null;
        return AwsConfig.IsLoopback(uri) ? new Uri(uri.GetLeftPart(UriPartial.Authority) + "/") : null;
    }

    static string Root(Uri u) => u.GetLeftPart(UriPartial.Authority) + u.AbsolutePath.TrimEnd('/');

    /// <summary>The base (scheme, host, port, path prefix; no trailing slash) of a bucket's URLs, and whether the
    /// bucket's name is in the path.</summary>
    public static (string Base, bool PathStyle) Bucket(AwsProfile p, string bucket, string region, Uri? testUrl)
    {
        if (p.EndpointError != null) throw new S3Exception(0, "BadEndpoint", $"BadEndpoint: profile {p.Name}: {p.EndpointError}.");
        if (p.EndpointUrl is { } e)
        {
            if (p.VirtualHosted && !bucket.Contains('.'))
                return ($"{e.Scheme}://{bucket}.{e.Authority}{e.AbsolutePath.TrimEnd('/')}", false);
            return (Root(e) + "/" + SigV4.Encode(bucket), true);
        }
        if (testUrl != null) return (Root(testUrl) + "/" + SigV4.Encode(bucket), true);
        var host = $"s3.{region}.{Suffix(region)}";
        return bucket.Contains('.') ? ($"https://{host}/{bucket}", true) : ($"https://{bucket}.{host}", false);
    }

    /// <summary>The URL of a key in a bucket (no query): the key's segments encoded, its slashes kept.</summary>
    public static string ObjectUrl(AwsProfile p, string bucket, string region, string key, Uri? testUrl)
    {
        var (b, _) = Bucket(p, bucket, region, testUrl);
        return b + "/" + SigV4.EncodePath(key);
    }

    /// <summary>The service URL for ListBuckets.</summary>
    public static string Service(AwsProfile p, string region, Uri? testUrl)
    {
        if (p.EndpointError != null) throw new S3Exception(0, "BadEndpoint", $"BadEndpoint: profile {p.Name}: {p.EndpointError}.");
        if (p.EndpointUrl is { } e) return Root(e) + "/";
        if (testUrl != null) return Root(testUrl) + "/";
        return $"https://s3.{region}.{Suffix(region)}/";
    }

    public static Uri Sts(string region, Uri? testUrl) =>
        testUrl != null ? new Uri(Root(testUrl) + "/__sts/") : new Uri($"https://sts.{region}.{Suffix(region)}/");

    public static Uri SsoPortal(string region, Uri? testUrl) =>
        testUrl != null ? new Uri(Root(testUrl) + "/__sso/") : new Uri($"https://portal.sso.{region}.{Suffix(region)}/");

    /// <summary>The DNS suffix of a region's partition (only the commercial one is supported; China works by name).</summary>
    static string Suffix(string region) => region.StartsWith("cn-", StringComparison.Ordinal) ? "amazonaws.com.cn" : "amazonaws.com";

    /// <summary>A region name that can go into a host name.</summary>
    public static bool ValidRegion(string? region) =>
        !string.IsNullOrEmpty(region) && region.Length <= 32 && region.All(c => c is >= 'a' and <= 'z' or >= '0' and <= '9' or '-');
}
