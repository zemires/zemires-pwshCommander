// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using PwshCommander.S3.Auth;
using PwshCommander.S3.Config;

namespace PwshCommander.S3.Rest;

/// <summary>
/// One S3 request. <see cref="Key"/> is the object key ("" for the bucket, and no bucket for the service);
/// <see cref="Headers"/> are lower-case names, all signed (content-type and content-md5 go on the body). The body is
/// <see cref="Body"/>[0..<see cref="Length"/>), its SHA-256 signed; <see cref="Progress"/> hears how much of it was
/// sent. <see cref="Action"/> and <see cref="Resource"/> name the IAM permission a refusal is about.
/// </summary>
public sealed record S3Request(AwsProfile Profile, string Method, string? Bucket, string Key)
{
    public List<KeyValuePair<string, string?>> Query { get; init; } = [];
    public Dictionary<string, string> Headers { get; init; } = new(StringComparer.Ordinal);
    public byte[]? Body { get; init; }
    public int Length { get; init; }
    public Action<long>? Progress { get; init; }
    /// <summary>Safe to send again after a server error (GET, HEAD, PUT of a whole object or part, DELETE).</summary>
    public bool Idempotent { get; init; } = true;
    public string Action { get; init; } = "";
    public string Resource { get; init; } = "";
    public TimeSpan? Timeout { get; init; }
}

/// <summary>The region of each bucket, as AWS last named it (one cache per process, shared by every runspace).</summary>
public static class BucketRegions
{
    static readonly ConcurrentDictionary<string, string> regions = new(StringComparer.Ordinal);

    static string K(AwsProfile p, string bucket) => p.Name + "|" + bucket;

    public static string? Get(AwsProfile p, string bucket) => regions.TryGetValue(K(p, bucket), out var r) ? r : null;

    public static void Set(AwsProfile p, string bucket, string? region)
    {
        if (Endpoints.ValidRegion(region)) regions[K(p, bucket)] = region!;
    }

    /// <summary>The region to send a bucket's requests to: known, else the profile's, else us-east-1 (which then
    /// redirects to the right one).</summary>
    public static string For(AwsProfile p, string? bucket) =>
        (bucket != null ? Get(p, bucket) : null) ?? (Endpoints.ValidRegion(p.Region) ? p.Region! : Endpoints.DefaultRegion);
}

/// <summary>
/// Sends signed S3 requests: credentials from the <see cref="CredentialBroker"/>, the bucket's region, SigV4 with the
/// body's hash. It repeats a request once for each of: credentials AWS calls expired or invalid (new ones), a bucket in
/// another region (the region AWS names), a clock that is off (AWS's time), and up to twice after a server error or
/// throttling (idempotent requests only, with a growing pause). Returns a successful response (the caller disposes it);
/// every failure is an <see cref="S3Exception"/> with a readable message, or an <see cref="AwsSignInException"/>.
/// </summary>
public sealed class S3Http
{
    static readonly Lazy<S3Http> shared = new(() => new S3Http(AwsHttp.Shared, CredentialBroker.Shared, TimeProvider.System, Endpoints.TestUrl));

    public static S3Http Shared => shared.Value;

    readonly AwsHttp http;
    readonly CredentialBroker broker;
    readonly TimeProvider clock;

    public Uri? TestUrl { get; }

    /// <summary>The pause before a retry after a server error (tests shorten it).</summary>
    internal TimeSpan RetryDelay { get; init; } = TimeSpan.FromMilliseconds(200);

    /// <summary>AWS's time minus ours, learnt from a RequestTimeTooSkewed answer.</summary>
    TimeSpan skew;

    public S3Http(AwsHttp http, CredentialBroker broker, TimeProvider clock, Uri? testUrl)
    {
        this.http = http;
        this.broker = broker;
        this.clock = clock;
        TestUrl = testUrl;
    }

    /// <summary>The config the credentials are resolved against (tests give their own).</summary>
    internal Func<AwsConfig> Config { get; init; } = () => AwsConfig.Current;

    public AwsCredentials Credentials(AwsProfile p, CancellationToken ct) => broker.Get(p, Config(), ct);

    public DateTimeOffset Now => clock.GetUtcNow() + skew;

    /// <summary>The URL of a request (exact, as signed).</summary>
    public Uri UrlOf(S3Request r, string region)
    {
        var url = r.Bucket == null ? Endpoints.Service(r.Profile, region, TestUrl)
            : Endpoints.Bucket(r.Profile, r.Bucket, region, TestUrl).Base + "/" + SigV4.EncodePath(r.Key);
        if (r.Query.Count > 0) url += "?" + SigV4.CanonicalQuery(r.Query);
        return AwsHttp.Exact(url);
    }

    public HttpResponseMessage Send(S3Request r, CancellationToken ct, HttpCompletionOption opt = HttpCompletionOption.ResponseContentRead)
    {
        var region = BucketRegions.For(r.Profile, r.Bucket);
        if (r.Profile.EndpointUrl != null) region = Endpoints.ValidRegion(r.Profile.Region) ? r.Profile.Region! : Endpoints.DefaultRegion;
        var payload = r.Body == null ? SigV4.EmptySha256 : SigV4.Sha256Hex(r.Body.AsSpan(0, r.Length));
        bool renewed = false, moved = false, skewed = false;
        var serverErrors = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var creds = Credentials(r.Profile, ct);
            var url = UrlOf(r, region);
            using var req = new HttpRequestMessage(new HttpMethod(r.Method), url);
            var headers = new Dictionary<string, string>(r.Headers, StringComparer.Ordinal);
            if (r.Body != null || r.Method is "PUT" or "POST")
            {
                req.Content = new BodyContent(r.Body ?? [], r.Body == null ? 0 : r.Length, r.Progress);
                foreach (var name in new[] { "content-type", "content-md5" })
                    if (headers.TryGetValue(name, out var v)) req.Content.Headers.TryAddWithoutValidation(name, v);
            }
            foreach (var (name, value) in headers)
                if (name is not "content-type" and not "content-md5") req.Headers.TryAddWithoutValidation(name, value);
            SigV4.Sign(req, headers, creds, region, "s3", payload, Now);

            var response = http.Execute(req, r.Timeout ?? AwsHttp.TimeoutFor(r.Body == null ? 0 : r.Length), ct, opt);
            if (response.IsSuccessStatusCode)
            {
                if (r.Bucket != null) Remember(r, response);
                return response;
            }
            var error = Error(r, response, url, ct);
            if (r.Bucket != null && error.Region != null) BucketRegions.Set(r.Profile, r.Bucket, error.Region);

            if (!renewed && error.Code is "ExpiredToken" or "InvalidToken" or "TokenRefreshRequired" or "ExpiredTokenException"
                or "InvalidAccessKeyId" && creds.Expiration != null)
            {
                renewed = true;
                broker.Invalidate(r.Profile.Name);
                continue;
            }
            if (!moved && r.Bucket != null && r.Profile.EndpointUrl == null && error.Region is { } there &&
                !there.Equals(region, StringComparison.Ordinal) &&
                (error.Status is 301 or 307 || error.Code is "AuthorizationHeaderMalformed" or "IllegalLocationConstraintException" or "PermanentRedirect"
                    || (error.Status == 400 && r.Method == "HEAD")))
            {
                moved = true;
                region = there;
                continue;
            }
            if (!skewed && error.Code is "RequestTimeTooSkewed" or "RequestExpired" or "SignatureDoesNotMatch" && error.ServerTime is { } server &&
                (server - clock.GetUtcNow()).Duration() > TimeSpan.FromMinutes(4))
            {
                skewed = true;
                skew = server - clock.GetUtcNow();
                continue;
            }
            if (r.Idempotent && serverErrors < 2 && (error.Status >= 500 || error.Code is "SlowDown" or "RequestTimeout" or "Throttling"))
            {
                serverErrors++;
                var pause = TimeSpan.FromMilliseconds(RetryDelay.TotalMilliseconds * Math.Pow(2, serverErrors - 1) * (0.5 + Random.Shared.NextDouble()));
                if (ct.WaitHandle.WaitOne(pause)) ct.ThrowIfCancellationRequested();
                continue;
            }
            throw error;
        }
    }

    static void Remember(S3Request r, HttpResponseMessage response)
    {
        if (response.Headers.TryGetValues("x-amz-bucket-region", out var v)) BucketRegions.Set(r.Profile, r.Bucket!, v.FirstOrDefault());
    }

    /// <summary>An S3 error from a failed response (disposed here): its code, message, region and AWS's time, and a
    /// message for the user that names the bucket, the key and, when refused, the permission.</summary>
    internal static S3Exception Error(S3Request r, HttpResponseMessage response, Uri url, CancellationToken ct)
    {
        using (response)
        {
            var status = (int)response.StatusCode;
            string? code = null, message = null, region = null;
            if (response.Headers.TryGetValues("x-amz-bucket-region", out var rv)) region = rv.FirstOrDefault();
            try
            {
                var body = response.Content.ReadAsStringAsync(ct).GetAwaiter().GetResult();
                if (body.Length > 65536) body = body[..65536];
                (code, message, var bodyRegion) = S3Exception.ParseBody(body);
                region ??= bodyRegion;
            }
            catch (Exception e) when (e is not OperationCanceledException) { }
            code ??= status switch
            {
                301 => "PermanentRedirect",
                307 => "TemporaryRedirect",
                400 => "BadRequest",
                403 => "AccessDenied",
                404 => r.Key.Length > 0 ? "NoSuchKey" : "NoSuchBucket",
                405 => "MethodNotAllowed",
                409 => "Conflict",
                412 => "PreconditionFailed",
                503 => "SlowDown",
                _ => null,
            };
            return new S3Exception(status, code, Message(r, status, code, message, url))
            {
                Region = Endpoints.ValidRegion(region) ? region : null,
                ServerTime = response.Headers.Date,
            };
        }
    }

    static string Where(S3Request r) =>
        r.Bucket == null ? "" : r.Key.Length == 0 ? $" (bucket {r.Bucket})" : $" (s3://{r.Bucket}/{r.Key})";

    internal static string Message(S3Request r, int status, string? code, string? message, Uri url)
    {
        var head = code ?? status.ToString(CultureInfo.InvariantCulture);
        var text = code switch
        {
            "NoSuchBucket" => $"NoSuchBucket: the bucket {r.Bucket} does not exist",
            "NoSuchKey" => $"NoSuchKey: s3://{r.Bucket}/{r.Key} does not exist",
            "InvalidObjectState" => $"InvalidObjectState: s3://{r.Bucket}/{r.Key} is archived (Glacier or Deep Archive): restore it first",
            _ => $"{head}: {FirstLine(message) ?? $"{r.Method} {S3Exception.WithoutQuery(url)} failed"}{Where(r)}",
        };
        if (status == 403 && code is "AccessDenied" or "AllAccessDisabled" && r.Action.Length > 0)
        {
            text += message != null && message.Contains("explicit deny", StringComparison.OrdinalIgnoreCase)
                ? $". An explicit deny (for example an SCP or a bucket policy) blocks {r.Action} on {r.Resource}."
                : $". Needs {r.Action} on {r.Resource}.";
        }
        return text;
    }

    static string? FirstLine(string? s)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        var i = s.IndexOfAny(['\r', '\n']);
        return (i < 0 ? s : s[..i]).Trim();
    }

    /// <summary>A request body from a byte array that reports how far it was sent (also again for a repeat).</summary>
    sealed class BodyContent(byte[] bytes, int count, Action<long>? progress) : HttpContent
    {
        protected override bool TryComputeLength(out long length) { length = count; return true; }

        protected override Task SerializeToStreamAsync(Stream target, TransportContext? context) =>
            SerializeToStreamAsync(target, context, CancellationToken.None);

        protected override async Task SerializeToStreamAsync(Stream target, TransportContext? context, CancellationToken ct)
        {
            const int chunk = 256 * 1024;
            for (var sent = 0; sent < count;)
            {
                var n = Math.Min(chunk, count - sent);
                await target.WriteAsync(bytes.AsMemory(sent, n), ct).ConfigureAwait(false);
                sent += n;
                progress?.Invoke(sent);
            }
        }

        protected override void SerializeToStream(Stream target, TransportContext? context, CancellationToken ct) =>
            SerializeToStreamAsync(target, context, ct).GetAwaiter().GetResult();
    }
}
