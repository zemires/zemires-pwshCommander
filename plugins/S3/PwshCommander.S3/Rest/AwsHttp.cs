// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net.Http.Headers;
using PwshCommander.S3.Config;

namespace PwshCommander.S3.Rest;

/// <summary>
/// The one HTTP client of the plugin (per process, redirects off, no proxy credentials of ours): sends a request with a
/// time limit, turning a timeout or a connection failure into an <see cref="S3Exception"/> with status 0. Any answer is
/// returned as it is; callers decide what a status means. Only https leaves here, http only to this computer.
/// </summary>
public sealed class AwsHttp
{
    public static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(30);

    static readonly Lazy<AwsHttp> shared = new(() => new AwsHttp(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false }));

    public static AwsHttp Shared => shared.Value;

    readonly HttpClient client;

    public AwsHttp(HttpMessageHandler handler)
    {
        client = new HttpClient(handler, disposeHandler: false) { Timeout = Timeout.InfiniteTimeSpan };
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("pwshCommander-S3", "1.0"));
    }

    /// <summary>30 s, plus 1 s per 64 KiB of request body (a slow upload is not a dead connection).</summary>
    public static TimeSpan TimeoutFor(long? bodyLength) => RequestTimeout + TimeSpan.FromSeconds((bodyLength ?? 0) / 65536.0);

    /// <summary>A copy done by S3 before it answers: 30 s plus 1 s per 10 MiB.</summary>
    public static TimeSpan CopyTimeoutFor(long length) => RequestTimeout + TimeSpan.FromSeconds(length / (10.0 * 1024 * 1024));

    public static void CheckScheme(Uri url)
    {
        if (url.Scheme == Uri.UriSchemeHttps) return;
        if (url.Scheme == Uri.UriSchemeHttp && AwsConfig.IsLoopback(url)) return;
        throw new S3Exception(0, "InsecureEndpoint", $"InsecureEndpoint: {url.GetLeftPart(UriPartial.Authority)} is not https.");
    }

    /// <summary>Sends <paramref name="request"/> (disposed by the caller) and returns the response, whatever its status.
    /// With <see cref="HttpCompletionOption.ResponseHeadersRead"/> the time limit covers the headers only.</summary>
    public HttpResponseMessage Execute(HttpRequestMessage request, TimeSpan timeout, CancellationToken ct,
        HttpCompletionOption opt = HttpCompletionOption.ResponseContentRead)
    {
        var url = request.RequestUri ?? throw new ArgumentException("The request has no URL.", nameof(request));
        CheckScheme(url);
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        try
        {
            return client.SendAsync(request, opt, cts.Token).GetAwaiter().GetResult();
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new S3Exception(0, "Timeout",
                $"Timeout: AWS did not answer within {(int)timeout.TotalSeconds} seconds ({request.Method} {S3Exception.WithoutQuery(url)}).");
        }
        catch (HttpRequestException ex)
        {
            throw new S3Exception(0, "ConnectionFailed",
                $"ConnectionFailed: could not reach {url.Host} ({request.Method} {S3Exception.WithoutQuery(url)}): {ex.Message}");
        }
    }

    /// <summary>A URL built from already-encoded parts, sent exactly as written (no path or query canonicalization),
    /// so that it matches its signature.</summary>
    public static Uri Exact(string url) => new(url, new UriCreationOptions { DangerousDisablePathAndQueryCanonicalization = true });
}
