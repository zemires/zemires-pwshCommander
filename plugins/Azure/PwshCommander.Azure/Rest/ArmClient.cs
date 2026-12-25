// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text.Json;

namespace PwshCommander.Azure.Rest;

public sealed record TenantInfo(string Id, string DefaultDomain, string DisplayName);

public sealed record SubscriptionInfo(string Id, string DisplayName, string State, string TenantId);

public sealed record AccountInfo(string Name, string Id, Uri BlobEndpoint, string Location, string Sku, string Kind, bool HnsEnabled)
{
    /// <summary>The folder of the saved connection or emulator (<c>#backup</c>) this account comes from, else null.</summary>
    internal string? Connection { get; init; }

    /// <summary>What authorizes its requests; null: the Entra token of the tenant. (Internal, so the record's text
    /// does not show it.)</summary>
    internal Auth.StorageCredential? Credential { get; init; }
}

/// <summary>Azure Resource Manager: tenants, subscriptions and storage accounts. The blob endpoint of an account is
/// the one ARM reports (<c>primaryEndpoints.blob</c>), never built from the name.</summary>
public sealed class ArmClient
{
    const string ListApi = "2022-12-01";
    const string StorageApi = "2023-05-01";

    readonly AzureHttp http;
    readonly Uri arm;
    readonly bool testMode;

    public ArmClient(AzureHttp? http = null, Uri? arm = null, bool? testMode = null)
    {
        this.http = http ?? AzureHttp.Shared;
        this.arm = arm ?? Endpoints.Arm;
        this.testMode = testMode ?? Endpoints.TestMode;
    }

    public IReadOnlyList<TenantInfo> Tenants(CancellationToken ct) =>
        Values(Url($"tenants?api-version={ListApi}"), null, ct)
            .Select(t => new TenantInfo(Str(t, "tenantId"), Str(t, "defaultDomain"), Str(t, "displayName")))
            .Where(t => t.Id.Length > 0)
            .ToList();

    public IReadOnlyList<SubscriptionInfo> Subscriptions(string tenantId, CancellationToken ct) =>
        Values(Url($"subscriptions?api-version={ListApi}"), tenantId, ct)
            .Select(s => new SubscriptionInfo(Str(s, "subscriptionId"), Str(s, "displayName"), Str(s, "state"),
                Str(s, "tenantId") is { Length: > 0 } t ? t : tenantId))
            .Where(s => s.Id.Length > 0)
            .ToList();

    public IReadOnlyList<AccountInfo> Accounts(string tenantId, string subscriptionId, CancellationToken ct)
    {
        var url = Url($"subscriptions/{Uri.EscapeDataString(subscriptionId)}/providers/Microsoft.Storage/storageAccounts?api-version={StorageApi}");
        var accounts = new List<AccountInfo>();
        foreach (var a in Values(url, tenantId, ct))
        {
            if (!a.TryGetProperty("properties", out var p) || p.ValueKind != JsonValueKind.Object) continue;
            if (!p.TryGetProperty("primaryEndpoints", out var ep) || ep.ValueKind != JsonValueKind.Object) continue;
            var blob = Str(ep, "blob");
            if (!Uri.TryCreate(blob, UriKind.Absolute, out var endpoint) || !EndpointAllowed(endpoint)) continue;
            var sku = a.TryGetProperty("sku", out var s) && s.ValueKind == JsonValueKind.Object ? Str(s, "name") : "";
            var hns = p.TryGetProperty("isHnsEnabled", out var h) && h.ValueKind == JsonValueKind.True;
            accounts.Add(new AccountInfo(Str(a, "name"), Str(a, "id"), endpoint, Str(a, "location"), sku, Str(a, "kind"), hns));
        }
        return accounts;
    }

    /// <summary>https, or http on loopback in test mode.</summary>
    internal static bool EndpointAllowed(Uri endpoint, bool testMode) =>
        endpoint.Scheme == Uri.UriSchemeHttps || (testMode && Endpoints.IsLoopback(endpoint));

    bool EndpointAllowed(Uri endpoint) => EndpointAllowed(endpoint, testMode);

    Uri Url(string relative) => new(arm, relative);

    /// <summary>The <c>value</c> items of every page; <c>nextLink</c> is followed only on the ARM host (the token
    /// goes nowhere else).</summary>
    IEnumerable<JsonElement> Values(Uri first, string? tenantId, CancellationToken ct)
    {
        var next = first;
        var pages = 0;
        while (next != null && pages++ < 1000)
        {
            var url = next;
            using var response = http.Send(() => new HttpRequestMessage(HttpMethod.Get, url), tenantId, AzureHttp.ManagementResource, ct);
            using var doc = JsonDocument.Parse(response.Content.ReadAsStringAsync(ct).GetAwaiter().GetResult());
            var root = doc.RootElement;
            if (root.TryGetProperty("value", out var value) && value.ValueKind == JsonValueKind.Array)
                foreach (var item in value.EnumerateArray())
                    yield return item.Clone();
            next = null;
            if (root.TryGetProperty("nextLink", out var link) && link.ValueKind == JsonValueKind.String &&
                Uri.TryCreate(link.GetString(), UriKind.Absolute, out var l))
            {
                if (!l.Authority.Equals(arm.Authority, StringComparison.OrdinalIgnoreCase) || l.Scheme != arm.Scheme)
                    throw new AzureRequestException(0, "InvalidNextLink",
                        $"InvalidNextLink: Azure returned a next page on another host ({l.Host}).");
                next = l;
            }
        }
    }

    static string Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
}
