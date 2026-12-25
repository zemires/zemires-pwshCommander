// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net.Http.Headers;
using PwshCommander.Azure.Auth;

namespace PwshCommander.Azure.Rest;

/// <summary>The one place requests leave from: bearer token per (tenant, resource), the pinned storage API version,
/// 30 s per request, one retry after a 401 (with a new token), and every failure as an
/// <see cref="AzureRequestException"/>. A sign-in problem passes through as <see cref="AzureSignInException"/>.
/// One <see cref="HttpClient"/> per process, redirects off; loopback addresses never go through a proxy. Requests of
/// a saved connection or the emulator carry its <see cref="StorageCredential"/> instead of a token.</summary>
public sealed class AzureHttp
{
    public const string ManagementResource = "https://management.azure.com/";
    public const string StorageResource = "https://storage.azure.com/";
    public const string StorageVersion = "2025-01-05";
    public static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(30);

    static readonly Lazy<AzureHttp> shared = new(() =>
        new AzureHttp(new SocketsHttpHandler { AllowAutoRedirect = false }, TokenBroker.Shared,
            new SocketsHttpHandler { AllowAutoRedirect = false, UseProxy = false }));

    public static AzureHttp Shared => shared.Value;

    /// <summary>30 s, plus 1 s per 64 KiB of request body (a slow upload is not a dead connection).</summary>
    internal static TimeSpan TimeoutFor(long? bodyLength) =>
        RequestTimeout + TimeSpan.FromSeconds((bodyLength ?? 0) / 65536.0);

    /// <summary>Put Blob From URL: the service copies before it answers, so 30 s plus 1 s per 10 MiB of the source.</summary>
    internal static TimeSpan CopyTimeoutFor(long sourceLength) =>
        RequestTimeout + TimeSpan.FromSeconds(sourceLength / (10.0 * 1024 * 1024));

    readonly HttpClient client;
    readonly HttpClient local;
    readonly TokenBroker tokens;

    public AzureHttp(HttpMessageHandler handler, TokenBroker tokens) : this(handler, tokens, handler) { }

    AzureHttp(HttpMessageHandler handler, TokenBroker tokens, HttpMessageHandler loopback)
    {
        client = new HttpClient(handler, disposeHandler: false) { Timeout = Timeout.InfiniteTimeSpan };
        local = new HttpClient(loopback, disposeHandler: false) { Timeout = Timeout.InfiniteTimeSpan };
        this.tokens = tokens;
    }

    /// <summary>A token for a header that needs one besides the request's own (copy source).</summary>
    internal string Token(string? tenantId, string resource, CancellationToken ct) => tokens.GetToken(tenantId, resource, ct);

    /// <summary>Sends the request <paramref name="make"/> builds (called again for the retry, so a body must be
    /// re-created from something seekable). Returns a successful response; the caller disposes it. With
    /// <see cref="HttpCompletionOption.ResponseHeadersRead"/> the 30 s cover getting the headers only.
    /// <paramref name="timeout"/> replaces the timeout from the body's length (a request the service works on
    /// before it answers). <paramref name="credential"/> authorizes instead of a token; there is no retry then.</summary>
    public HttpResponseMessage Send(Func<HttpRequestMessage> make, string? tenantId, string resource, CancellationToken ct,
        HttpCompletionOption opt = HttpCompletionOption.ResponseContentRead, TimeSpan? timeout = null,
        StorageCredential? credential = null)
    {
        var storage = string.Equals(resource, StorageResource, StringComparison.OrdinalIgnoreCase);
        for (var attempt = 0; ; attempt++)
        {
            var token = credential == null ? tokens.GetToken(tenantId, resource, ct) : null;
            using var request = make();
            if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            if (storage) request.Headers.TryAddWithoutValidation("x-ms-version", StorageVersion);
            else request.Headers.Accept.ParseAdd("application/json");
            var method = request.Method.Method;
            var uri = request.RequestUri ?? new Uri("about:blank");
            // Last: a signature covers the headers above.
            credential?.Apply(request);

            HttpResponseMessage response;
            using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                var limit = timeout ?? TimeoutFor(request.Content?.Headers.ContentLength);
                cts.CancelAfter(limit);
                try
                {
                    response = (Endpoints.IsLoopback(uri) ? local : client).SendAsync(request, opt, cts.Token).GetAwaiter().GetResult();
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    throw new AzureRequestException(0, "Timeout",
                        $"Timeout: Azure did not answer within {(int)limit.TotalSeconds} seconds ({method} {AzureRequestException.WithoutQuery(uri)}).");
                }
                catch (HttpRequestException ex)
                {
                    throw new AzureRequestException(0, "ConnectionFailed",
                        credential?.Unreachable ?? AzureRequestException.Sanitize($"ConnectionFailed: could not reach Azure ({method} {AzureRequestException.WithoutQuery(uri)}): {ex.Message}"));
                }
                if (response.IsSuccessStatusCode) return response;
                if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized && attempt == 0 && credential == null)
                {
                    response.Dispose();
                    tokens.Invalidate(tenantId, resource);
                    continue;
                }
                throw AzureRequestException.From(response, method, uri, cts.Token, credential);
            }
        }
    }
}
