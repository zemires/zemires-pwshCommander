// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using Microsoft.Extensions.Time.Testing;
using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class TokenBrokerTests
{
    const string Arm = "https://management.azure.com/";

    sealed class FakeSource : ITokenSource
    {
        readonly FakeTimeProvider clock;
        public FakeSource(FakeTimeProvider clock, string name = "fake") { this.clock = clock; Name = name; }
        public string Name { get; }
        public int Calls;
        public TimeSpan Life = TimeSpan.FromHours(1);
        public bool Fail;
        public Exception? Throw;
        public ManualResetEventSlim? Gate;

        public AzureToken Get(string? tenantId, string resource, CancellationToken ct)
        {
            var n = Interlocked.Increment(ref Calls);
            Gate?.Wait(TimeSpan.FromSeconds(10));
            if (Throw != null) throw Throw;
            if (Fail) throw new TokenUnavailableException($"{Name} has no sign-in");
            return new AzureToken($"{Name}-{tenantId ?? "home"}-{n}", clock.GetUtcNow() + Life);
        }
    }

    static (FakeTimeProvider clock, FakeSource source, TokenBroker broker) Make()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 15, 12, 0, 0, TimeSpan.Zero));
        var source = new FakeSource(clock);
        return (clock, source, new TokenBroker(new ITokenSource[] { source }, clock));
    }

    [Fact]
    public void CachesPerTenantAndResource()
    {
        var (_, source, broker) = Make();
        var a = broker.GetToken("contoso.com", Arm, CancellationToken.None);
        var b = broker.GetToken("contoso.com", Arm, CancellationToken.None);
        Assert.Equal(a, b);
        Assert.Equal(1, source.Calls);
        broker.GetToken("fabrikam.com", Arm, CancellationToken.None);
        Assert.Equal(2, source.Calls);
        broker.GetToken("contoso.com", "https://storage.azure.com/", CancellationToken.None);
        Assert.Equal(3, source.Calls);
    }

    [Fact]
    public void RefreshesInBackgroundUnder10Minutes()
    {
        var (clock, source, broker) = Make();
        var first = broker.GetToken(null, Arm, CancellationToken.None);
        clock.Advance(TimeSpan.FromMinutes(51)); // 9 min left
        source.Gate = new ManualResetEventSlim(false);
        Assert.Equal(first, broker.GetToken(null, Arm, CancellationToken.None)); // at once, while the refresh waits
        source.Gate.Set();
        Assert.True(broker.PendingRefresh(null, Arm)?.Wait(TimeSpan.FromSeconds(10)) ?? true);
        Assert.Equal(2, source.Calls);
        var next = broker.GetToken(null, Arm, CancellationToken.None);
        Assert.NotEqual(first, next);
        Assert.Equal(2, source.Calls);
    }

    [Fact]
    public void BlocksUnder2Minutes()
    {
        var (clock, source, broker) = Make();
        var first = broker.GetToken(null, Arm, CancellationToken.None);
        clock.Advance(TimeSpan.FromMinutes(59)); // 1 min left
        var next = broker.GetToken(null, Arm, CancellationToken.None);
        Assert.NotEqual(first, next);
        Assert.Equal(2, source.Calls);
    }

    [Fact]
    public void InvalidateForcesNewToken()
    {
        var (_, source, broker) = Make();
        var first = broker.GetToken("t", Arm, CancellationToken.None);
        broker.Invalidate("t", Arm);
        var next = broker.GetToken("t", Arm, CancellationToken.None);
        Assert.NotEqual(first, next);
        Assert.Equal(2, source.Calls);
    }

    [Fact]
    public void FallsBackToSecondSource()
    {
        var clock = new FakeTimeProvider();
        var a = new FakeSource(clock, "a") { Fail = true };
        var b = new FakeSource(clock, "b");
        var broker = new TokenBroker(new ITokenSource[] { a, b }, clock);
        Assert.StartsWith("b-", broker.GetToken(null, Arm, CancellationToken.None));
        Assert.Equal(1, a.Calls);
    }

    [Fact]
    public void PrefersTheSourceThatWorkedLast()
    {
        var clock = new FakeTimeProvider();
        var a = new FakeSource(clock, "a") { Fail = true };
        var b = new FakeSource(clock, "b");
        var broker = new TokenBroker(new ITokenSource[] { a, b }, clock);
        broker.GetToken("t1", Arm, CancellationToken.None);
        a.Fail = false;
        Assert.StartsWith("b-", broker.GetToken("t2", Arm, CancellationToken.None));
        Assert.Equal(1, a.Calls);
    }

    [Fact]
    public void RemembersFailureFor5Seconds()
    {
        var (clock, source, broker) = Make();
        source.Fail = true;
        Assert.Throws<AzureSignInException>(() => broker.GetToken("t", Arm, CancellationToken.None));
        Assert.Throws<AzureSignInException>(() => broker.GetToken("t", Arm, CancellationToken.None));
        Assert.Equal(1, source.Calls);
        clock.Advance(TimeSpan.FromSeconds(5));
        source.Fail = false;
        broker.GetToken("t", Arm, CancellationToken.None);
        Assert.Equal(2, source.Calls);
    }

    [Fact]
    public void AValidTokenOutlivesAFailedRefresh()
    {
        var (clock, source, broker) = Make();
        var first = broker.GetToken(null, Arm, CancellationToken.None);
        clock.Advance(TimeSpan.FromMinutes(59)); // 1 min left: a request waits for the refresh
        source.Fail = true;
        Assert.Equal(first, broker.GetToken(null, Arm, CancellationToken.None)); // the refresh failed; the token still works
        Assert.Equal(first, broker.GetToken(null, Arm, CancellationToken.None)); // within the 5 s the failure is remembered
        Assert.Equal(2, source.Calls);
        clock.Advance(TimeSpan.FromSeconds(46)); // 14 s left: too little to hand out
        Assert.Throws<AzureSignInException>(() => broker.GetToken(null, Arm, CancellationToken.None));
        Assert.Equal(3, source.Calls);
    }

    [Fact]
    public void FailureOfOneTenantLeavesOthersWorking()
    {
        var (_, source, broker) = Make();
        source.Fail = true;
        Assert.Throws<AzureSignInException>(() => broker.GetToken("t1", Arm, CancellationToken.None));
        source.Fail = false;
        broker.GetToken("t2", Arm, CancellationToken.None);
    }

    [Fact]
    public void SignInMessageNamesTenant()
    {
        var (_, source, broker) = Make();
        source.Fail = true;
        var e = Assert.Throws<AzureSignInException>(() => broker.GetToken("contoso.com", Arm, CancellationToken.None));
        Assert.Equal("Azure sign-in for contoso.com has expired or is missing: run Connect-AzAccount -Tenant contoso.com (or az login --tenant contoso.com), then Ctrl+R.", e.Message);
        Assert.Equal("home", new AzureSignInException("home").TenantLabel);
    }

    [Fact]
    public void SignInMessageNamesAutosaveWhenAzHasNoContext()
    {
        var clock = new FakeTimeProvider();
        var az = new FakeSource(clock, "Az") { Throw = new TokenUnavailableException("Run Connect-AzAccount to login.") { NoContext = true } };
        var cli = new FakeSource(clock, "Azure CLI") { Fail = true };
        var broker = new TokenBroker(new ITokenSource[] { az, cli }, clock);
        var e = Assert.Throws<AzureSignInException>(() => broker.GetToken("contoso.com", Arm, CancellationToken.None));
        Assert.Equal("Azure sign-in for contoso.com has expired or is missing: run Connect-AzAccount -Tenant contoso.com (or az login --tenant contoso.com), then Ctrl+R." +
            " If you signed in with Connect-AzAccount in another session, Az context autosave may be off: run Enable-AzContextAutosave, or az login.", e.Message);
    }

    [Fact]
    public void NoSourcesIsASignInError()
    {
        var broker = new TokenBroker(Array.Empty<ITokenSource>(), new FakeTimeProvider());
        Assert.Throws<AzureSignInException>(() => broker.GetToken(null, Arm, CancellationToken.None));
    }

    [Fact]
    public void BackgroundRefreshFailureDoesNotThrow()
    {
        var unobserved = 0;
        EventHandler<UnobservedTaskExceptionEventArgs> h = (_, _) => Interlocked.Increment(ref unobserved);
        TaskScheduler.UnobservedTaskException += h;
        try
        {
            var (clock, source, broker) = Make();
            var first = broker.GetToken(null, Arm, CancellationToken.None);
            clock.Advance(TimeSpan.FromMinutes(55));
            source.Throw = new InvalidOperationException("boom");
            Assert.Equal(first, broker.GetToken(null, Arm, CancellationToken.None));
            broker.PendingRefresh(null, Arm)?.Wait(TimeSpan.FromSeconds(10));
            Assert.Equal(first, broker.GetToken(null, Arm, CancellationToken.None));
            GC.Collect();
            GC.WaitForPendingFinalizers();
            Assert.Equal(0, unobserved);
        }
        finally { TaskScheduler.UnobservedTaskException -= h; }
    }

    [Fact]
    public void SharedSourcesInTestMode()
    {
        var withToken = TokenBroker.SourcesFor(new Dictionary<string, string?>
        {
            ["PWSHCMD_AZURE_ARM_URL"] = "http://127.0.0.1:5000",
            ["PWSHCMD_AZURE_TEST_TOKEN"] = "abc",
        });
        Assert.IsType<TestTokenSource>(Assert.Single(withToken));
        Assert.Equal("abc", withToken[0].Get(null, Arm, CancellationToken.None).Value);

        Assert.Empty(TokenBroker.SourcesFor(new Dictionary<string, string?> { ["PWSHCMD_AZURE_ARM_URL"] = "http://localhost:5000" }));

        var real = TokenBroker.SourcesFor(new Dictionary<string, string?>
        {
            ["PWSHCMD_AZURE_ARM_URL"] = "https://evil.example.com",
            ["PWSHCMD_AZURE_TEST_TOKEN"] = "abc",
        });
        Assert.Collection(real, s => Assert.IsType<AzHelperSource>(s), s => Assert.IsType<AzCliSource>(s));
        foreach (var s in real) (s as IDisposable)?.Dispose();
    }

    [Theory]
    [InlineData(null, "https://management.azure.com/", false)]
    [InlineData("http://127.0.0.1:8080", "http://127.0.0.1:8080/", true)]
    [InlineData("https://localhost:8443/", "https://localhost:8443/", true)]
    [InlineData("http://[::1]:9000", "http://[::1]:9000/", true)]
    [InlineData("http://10.0.0.1:8080", "https://management.azure.com/", false)]
    [InlineData("https://management.example.com", "https://management.azure.com/", false)]
    [InlineData("ftp://127.0.0.1/", "https://management.azure.com/", false)]
    [InlineData("not a url", "https://management.azure.com/", false)]
    public void EndpointsHonourOnlyLoopback(string? url, string arm, bool test)
    {
        var e = Endpoints.From(new Dictionary<string, string?> { ["PWSHCMD_AZURE_ARM_URL"] = url, ["PWSHCMD_AZURE_TEST_TOKEN"] = "tok" });
        Assert.Equal(arm, e.Arm.AbsoluteUri);
        Assert.Equal(test, e.TestMode);
        Assert.Equal(test ? "tok" : null, e.TestToken);
    }
}
