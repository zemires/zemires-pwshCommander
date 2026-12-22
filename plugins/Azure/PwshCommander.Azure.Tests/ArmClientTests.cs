// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class ArmClientTests
{
    static string Account(string name, string blob = "https://{0}.blob.core.windows.net/") =>
        "{\"id\":\"/subscriptions/s/a/" + name + "\",\"name\":\"" + name + "\",\"location\":\"westeurope\",\"kind\":\"StorageV2\"," +
        "\"sku\":{\"name\":\"Standard_LRS\"},\"properties\":{\"isHnsEnabled\":true,\"primaryEndpoints\":{\"blob\":\"" + string.Format(blob, name) + "\"}}}";

    [Fact]
    public void FollowsNextLink()
    {
        var arm = new Uri("https://management.azure.com/");
        var (http, _, handler) = Fakes.Http((req, _) => FakeHandler.Text(HttpStatusCode.OK,
            req.RequestUri!.Query.Contains("page2")
                ? "{\"value\":[" + Account("c") + "]}"
                : "{\"value\":[" + Account("a") + "," + Account("b") + "],\"nextLink\":\"https://management.azure.com/next?page2=1\"}",
            "application/json"));
        var accounts = new ArmClient(http, arm, false).Accounts("tenant", "sub", default);
        Assert.Equal(new[] { "a", "b", "c" }, accounts.Select(a => a.Name));
        Assert.Equal(2, handler.Requests.Count);
        Assert.Contains("api-version=2023-05-01", handler.Requests[0].Url.Query);
        Assert.StartsWith("/subscriptions/sub/providers/Microsoft.Storage/storageAccounts", handler.Requests[0].Url.AbsolutePath.TrimStart('/').Insert(0, "/"));
        Assert.True(accounts[0].HnsEnabled);
        Assert.Equal("Standard_LRS", accounts[0].Sku);
        Assert.Equal("StorageV2", accounts[0].Kind);
        Assert.Equal("westeurope", accounts[0].Location);
    }

    [Fact]
    public void ReadsBlobEndpointFromPrimaryEndpoints()
    {
        var arm = new Uri("http://127.0.0.1:9/");
        var (http, _, _) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.OK,
            "{\"value\":[" + Account("acct", "http://127.0.0.1:9/{0}/") + "]}", "application/json"));
        var accounts = new ArmClient(http, arm, true).Accounts("t", "s", default);
        Assert.Equal("http://127.0.0.1:9/acct/", accounts.Single().BlobEndpoint.AbsoluteUri);
    }

    [Fact]
    public void HttpEndpointsAreSkippedOutsideTestMode()
    {
        var (http, _, _) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.OK,
            "{\"value\":[" + Account("acct", "http://127.0.0.1:9/{0}/") + "," + Account("ok") + "]}", "application/json"));
        var accounts = new ArmClient(http, new Uri("https://management.azure.com/"), false).Accounts("t", "s", default);
        Assert.Equal(new[] { "ok" }, accounts.Select(a => a.Name));
    }

    [Fact]
    public void NextLinkOnAnotherHostIsRefused()
    {
        var (http, _, handler) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.OK,
            "{\"value\":[],\"nextLink\":\"https://evil.example/next\"}", "application/json"));
        Assert.Throws<AzureRequestException>(() => new ArmClient(http, new Uri("https://management.azure.com/"), false).Accounts("t", "s", default));
        Assert.Single(handler.Requests);
    }

    [Fact]
    public void ReadsTenantsAndSubscriptions()
    {
        var (http, _, handler) = Fakes.Http((req, _) => FakeHandler.Text(HttpStatusCode.OK,
            req.RequestUri!.AbsolutePath.EndsWith("tenants")
                ? "{\"value\":[{\"tenantId\":\"t1\",\"defaultDomain\":\"x.onmicrosoft.com\",\"displayName\":\"X\"}]}"
                : "{\"value\":[{\"subscriptionId\":\"s1\",\"displayName\":\"Sub\",\"state\":\"Enabled\",\"tenantId\":\"t1\"}]}",
            "application/json"));
        var c = new ArmClient(http, new Uri("https://management.azure.com/"), false);
        Assert.Equal(new TenantInfo("t1", "x.onmicrosoft.com", "X"), c.Tenants(default).Single());
        Assert.Equal(new SubscriptionInfo("s1", "Sub", "Enabled", "t1"), c.Subscriptions("t1", default).Single());
        Assert.Contains("api-version=2022-12-01", handler.Requests[0].Url.Query);
    }
}
