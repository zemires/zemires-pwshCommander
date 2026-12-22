// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Azure.Auth;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class AzHelperProtocolTests
{
    [Fact]
    public void ParsesReplies()
    {
        var ready = AzHelperSource.ParseLine("{\"ready\":true,\"az\":true}");
        Assert.NotNull(ready);
        Assert.True(ready!.Ready);
        Assert.True(ready.Az);

        var noModule = AzHelperSource.ParseLine("{\"ready\":true,\"az\":false}");
        Assert.True(noModule!.Ready);
        Assert.False(noModule.Az);

        var token = AzHelperSource.ParseLine("{\"id\":3,\"token\":\"secret\",\"expiresOn\":\"2026-12-15T13:00:00.0000000+00:00\"}");
        Assert.Equal(3, token!.Id);
        Assert.Equal("secret", token.Token);
        Assert.Equal(new DateTimeOffset(2026, 12, 15, 13, 0, 0, TimeSpan.Zero), token.ExpiresOn);
        Assert.Null(token.Error);

        var error = AzHelperSource.ParseLine("{\"id\":4,\"error\":\"Run Connect-AzAccount to login.\",\"noAz\":false}");
        Assert.Equal(4, error!.Id);
        Assert.Equal("Run Connect-AzAccount to login.", error.Error);
        Assert.False(error.NoAz);

        var noAz = AzHelperSource.ParseLine("{\"id\":5,\"error\":\"Az.Accounts is not installed\",\"noAz\":true}");
        Assert.True(noAz!.NoAz);
    }

    [Theory]
    [InlineData("")]
    [InlineData("WARNING: something Az printed")]
    [InlineData("[1,2]")]
    [InlineData("{not json")]
    public void IgnoresOtherLines(string line) => Assert.Null(AzHelperSource.ParseLine(line));

    [Theory]
    [InlineData("Run Connect-AzAccount to login.", true)]
    [InlineData("Your Azure credentials have not been set up or have expired, please run Connect-AzAccount to set up your Azure credentials.", true)]
    [InlineData("No account found in the context. Please login using Connect-AzAccount.", true)]
    [InlineData("AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication. Run Connect-AzAccount to login.", false)]
    [InlineData("AADSTS90002: Tenant 'x' not found.", false)]
    [InlineData("AADSTS53003: Access has been blocked by Conditional Access policies.", false)]
    public void TellsNoContextFromTenantErrors(string error, bool noContext) =>
        Assert.Equal(noContext, AzHelperSource.IsNoContext(error));

    [Fact]
    public void RestartsOnlyForAStaleContext()
    {
        var now = new DateTimeOffset(2026, 12, 15, 12, 0, 0, TimeSpan.Zero);
        Assert.False(AzHelperSource.ShouldRestart(false, now, now.AddMinutes(-10))); // tenant error: keep the helper
        Assert.False(AzHelperSource.ShouldRestart(true, now, now.AddSeconds(-30)));  // no context, helper is fresh
        Assert.True(AzHelperSource.ShouldRestart(true, now, now.AddSeconds(-60)));   // no context, helper a minute old
        Assert.True(AzHelperSource.ShouldRestart(true, now, null));
    }

    [Fact]
    public void FormatsRequests()
    {
        Assert.Equal("{\"id\":1,\"tenant\":null,\"resource\":\"https://storage.azure.com/\"}", AzHelperSource.Request(1, null, "https://storage.azure.com/"));
        Assert.Equal("{\"id\":2,\"tenant\":\"contoso.com\",\"resource\":\"https://management.azure.com/\"}", AzHelperSource.Request(2, "contoso.com", "https://management.azure.com/"));
    }
}

public class AzCliSourceTests
{
    [Fact]
    public void ParsesEpochExpiry()
    {
        var t = AzCliSource.Parse("{\"accessToken\":\"x\",\"expiresOn\":\"2026-12-15 14:00:00.000000\",\"expires_on\":1797336000,\"tokenType\":\"Bearer\"}");
        Assert.Equal("x", t.Value);
        Assert.Equal(DateTimeOffset.FromUnixTimeSeconds(1797336000), t.ExpiresOn);
    }

    [Fact]
    public void FallsBackToLocalExpiresOn()
    {
        var t = AzCliSource.Parse("{\"accessToken\":\"x\",\"expiresOn\":\"2026-12-15 14:00:00.000000\"}");
        Assert.Equal(new DateTimeOffset(new DateTime(2026, 12, 15, 14, 0, 0, DateTimeKind.Local)), t.ExpiresOn);
    }

    [Theory]
    [InlineData("contoso.com", true)]
    [InlineData("72f988bf-86f1-41af-91ab-2d7cd011db47", true)]
    [InlineData("a&calc", false)]
    [InlineData("a b", false)]
    [InlineData("\"x", false)]
    public void TenantMustBeSafe(string tenant, bool ok) => Assert.Equal(ok, AzCliSource.SafeArg(tenant));
}
