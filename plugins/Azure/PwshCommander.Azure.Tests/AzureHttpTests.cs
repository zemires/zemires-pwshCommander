// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class AzureHttpTests
{
    static HttpRequestMessage Get(string url = "https://acct.blob.core.windows.net/c") => new(HttpMethod.Get, url);

    [Fact]
    public void RetriesOnceAfter401()
    {
        var (http, source, handler) = Fakes.Http((_, n) => n == 1 ? new HttpResponseMessage(HttpStatusCode.Unauthorized) : FakeHandler.Text(HttpStatusCode.OK, "ok"));
        using var r = http.Send(() => Get(), "t", AzureHttp.StorageResource, default);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        Assert.Equal(2, handler.Requests.Count);
        Assert.Equal(2, source.Calls); // the 401 dropped the token, the retry asked again
        Assert.Equal("Bearer tok-1", handler.Requests[0].Headers["Authorization"]);
        Assert.Equal("Bearer tok-2", handler.Requests[1].Headers["Authorization"]);
        Assert.Equal(AzureHttp.StorageVersion, handler.Requests[0].Headers["x-ms-version"]);
    }

    [Fact]
    public void SecondFailureIsError()
    {
        var (http, _, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.Unauthorized));
        var e = Assert.Throws<AzureRequestException>(() => http.Send(() => Get(), "t", AzureHttp.StorageResource, default));
        Assert.Equal(401, e.Status);
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public void ForbiddenMismatchNamesRole()
    {
        var (http, _, _) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.Forbidden,
            "<Error><Code>AuthorizationPermissionMismatch</Code><Message>This request is not authorized to perform this operation using this permission.\nRequestId:1\nTime:2</Message></Error>"));
        var e = Assert.Throws<AzureRequestException>(() => http.Send(() => Get(), "t", AzureHttp.StorageResource, default));
        Assert.Equal(403, e.Status);
        Assert.Equal("AuthorizationPermissionMismatch", e.Code);
        Assert.Contains("Storage Blob Data Reader (or Contributor)", e.Message);
        Assert.StartsWith("AuthorizationPermissionMismatch: This request is not authorized", e.Message);
        Assert.DoesNotContain("RequestId", e.Message);
    }

    [Fact]
    public void MessagesHaveNoQuery()
    {
        var (http, _, _) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.InternalServerError, ""));
        var e = Assert.Throws<AzureRequestException>(() => http.Send(() => Get("https://acct.blob.core.windows.net/c/b?sig=x&se=2027"), "t", AzureHttp.StorageResource, default));
        Assert.DoesNotContain("sig", e.Message);
        Assert.Contains("https://acct.blob.core.windows.net/c/b", e.Message);

        var (http2, _, _) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.BadRequest,
            "<Error><Code>InvalidUri</Code><Message>bad https://x.blob.core.windows.net/c/b?sig=secret end</Message></Error>"));
        var e2 = Assert.Throws<AzureRequestException>(() => http2.Send(() => Get(), "t", AzureHttp.StorageResource, default));
        Assert.DoesNotContain("secret", e2.Message);
        Assert.DoesNotContain("sig", e2.Message);
    }

    [Fact]
    public void ArmRequestsAskForJsonAndNoStorageVersion()
    {
        var (http, _, handler) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.OK, "{}", "application/json"));
        http.Send(() => Get("https://management.azure.com/tenants"), null, AzureHttp.ManagementResource, default).Dispose();
        Assert.False(handler.Requests[0].Headers.ContainsKey("x-ms-version"));
        Assert.Contains("application/json", handler.Requests[0].Headers["Accept"]);
    }

    [Fact]
    public void ArmErrorsUseJsonCodeAndMessage()
    {
        var (http, _, _) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.Forbidden,
            "{\"error\":{\"code\":\"AuthorizationFailed\",\"message\":\"no access\"}}", "application/json"));
        var e = Assert.Throws<AzureRequestException>(() => http.Send(() => Get("https://management.azure.com/x"), null, AzureHttp.ManagementResource, default));
        Assert.Equal("AuthorizationFailed: no access", e.Message);
    }

    [Fact]
    public void TimeoutGrowsWithBodyLength()
    {
        Assert.Equal(TimeSpan.FromSeconds(30), AzureHttp.TimeoutFor(null));
        Assert.Equal(TimeSpan.FromSeconds(30), AzureHttp.TimeoutFor(0));
        Assert.Equal(TimeSpan.FromSeconds(30 + 128), AzureHttp.TimeoutFor(8L * 1024 * 1024)); // Put Blob max / one block
    }
}
