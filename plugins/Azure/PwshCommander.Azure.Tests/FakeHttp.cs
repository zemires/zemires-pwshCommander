// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Text;
using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Rest;

namespace PwshCommander.Azure.Tests;

/// <summary>A handler that answers from a function and records every request (method, URL, headers, body text).</summary>
sealed class FakeHandler(Func<HttpRequestMessage, int, HttpResponseMessage> answer) : HttpMessageHandler
{
    public sealed record Seen(HttpMethod Method, Uri Url, Dictionary<string, string> Headers, string Body);

    public List<Seen> Requests { get; } = new();

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var headers = request.Headers.ToDictionary(h => h.Key, h => string.Join(",", h.Value), StringComparer.OrdinalIgnoreCase);
        var body = request.Content == null ? "" : await request.Content.ReadAsStringAsync(ct);
        lock (Requests) Requests.Add(new Seen(request.Method, request.RequestUri!, headers, body));
        return answer(request, Requests.Count);
    }

    public static HttpResponseMessage Text(HttpStatusCode status, string body, string type = "application/xml") =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, type) };
}

sealed class CountingSource : ITokenSource
{
    public string Name => "fake";
    public int Calls;
    public AzureToken Get(string? tenantId, string resource, CancellationToken ct) =>
        new($"tok-{Interlocked.Increment(ref Calls)}", DateTimeOffset.UtcNow.AddHours(1));
}

static class Fakes
{
    public static (AzureHttp http, CountingSource source, FakeHandler handler) Http(Func<HttpRequestMessage, int, HttpResponseMessage> answer)
    {
        var source = new CountingSource();
        var handler = new FakeHandler(answer);
        return (new AzureHttp(handler, new TokenBroker(new ITokenSource[] { source }, TimeProvider.System)), source, handler);
    }

    public static AccountInfo Account(string endpoint = "https://acct.blob.core.windows.net/") =>
        new("acct", "/subscriptions/s/x", new Uri(endpoint), "westeurope", "Standard_LRS", "StorageV2", false);
}
