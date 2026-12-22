// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using Microsoft.Extensions.Time.Testing;
using PwshCommander.S3.Auth;
using Xunit;

namespace PwshCommander.S3.Tests;

public class BrokerTests
{
    static readonly DateTimeOffset Start = new(2026, 12, 17, 10, 0, 0, TimeSpan.Zero);

    [Fact]
    public void LongTermKeysAreKept()
    {
        var calls = 0;
        var (cfg, _) = Fakes.Config("[default]\n");
        var b = new CredentialBroker((_, _, _) => { calls++; return Fakes.Creds; }, new FakeTimeProvider(Start));
        var p = cfg.Profiles[0];
        b.Get(p, cfg, CancellationToken.None);
        b.Get(p, cfg, CancellationToken.None);
        Assert.Equal(1, calls);
    }

    [Fact]
    public void RefreshesEarlyInTheBackgroundAndBlocksLate()
    {
        var clock = new FakeTimeProvider(Start);
        var calls = 0;
        var (cfg, _) = Fakes.Config("[default]\n");
        var b = new CredentialBroker((_, _, _) =>
        {
            var n = Interlocked.Increment(ref calls);
            return Fakes.Creds with { AccessKeyId = "K" + n, Expiration = clock.GetUtcNow().AddMinutes(30) };
        }, clock);
        var p = cfg.Profiles[0];
        Assert.Equal("K1", b.Get(p, cfg, CancellationToken.None).AccessKeyId);

        clock.Advance(TimeSpan.FromMinutes(25)); // 5 minutes left: the old one, a new one is fetched meanwhile
        Assert.Equal("K1", b.Get(p, cfg, CancellationToken.None).AccessKeyId);
        b.PendingRefresh(p, cfg)?.Wait();
        Assert.Equal("K2", b.Get(p, cfg, CancellationToken.None).AccessKeyId);

        clock.Advance(TimeSpan.FromMinutes(29)); // 1 minute left: waits for a new one
        Assert.Equal("K3", b.Get(p, cfg, CancellationToken.None).AccessKeyId);
    }

    [Fact]
    public void AFailureIsRememberedBriefly()
    {
        var clock = new FakeTimeProvider(Start);
        var calls = 0;
        var (cfg, _) = Fakes.Config("[default]\n");
        var b = new CredentialBroker((p, _, _) => { calls++; throw new AwsSignInException(p.Name, "no"); }, clock);
        var p = cfg.Profiles[0];
        Assert.Throws<AwsSignInException>(() => b.Get(p, cfg, CancellationToken.None));
        Assert.Throws<AwsSignInException>(() => b.Get(p, cfg, CancellationToken.None));
        Assert.Equal(1, calls);
        clock.Advance(TimeSpan.FromSeconds(6));
        Assert.Throws<AwsSignInException>(() => b.Get(p, cfg, CancellationToken.None));
        Assert.Equal(2, calls);
    }

    [Fact]
    public void AStillValidCredentialOutlivesAFailedRefresh()
    {
        var clock = new FakeTimeProvider(Start);
        var fail = false;
        var (cfg, _) = Fakes.Config("[default]\n");
        var b = new CredentialBroker((p, _, _) => fail ? throw new AwsSignInException(p.Name, "no")
            : Fakes.Creds with { Expiration = clock.GetUtcNow().AddMinutes(30) }, clock);
        var p = cfg.Profiles[0];
        b.Get(p, cfg, CancellationToken.None);
        fail = true;
        clock.Advance(TimeSpan.FromMinutes(29)); // 60 s left, refresh fails
        Assert.NotNull(b.Get(p, cfg, CancellationToken.None));
        clock.Advance(TimeSpan.FromSeconds(50)); // 10 s left
        Assert.Throws<AwsSignInException>(() => b.Get(p, cfg, CancellationToken.None));
    }

    [Fact]
    public void InvalidateFetchesAgain()
    {
        var calls = 0;
        var (cfg, _) = Fakes.Config("[default]\n");
        var b = new CredentialBroker((_, _, _) => { calls++; return Fakes.Creds; }, new FakeTimeProvider(Start));
        var p = cfg.Profiles[0];
        b.Get(p, cfg, CancellationToken.None);
        b.Invalidate(p.Name);
        b.Get(p, cfg, CancellationToken.None);
        Assert.Equal(2, calls);
    }
}
