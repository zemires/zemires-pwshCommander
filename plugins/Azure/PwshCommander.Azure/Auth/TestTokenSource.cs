// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Azure.Auth;

/// <summary>The fixed token of <c>PWSHCMD_AZURE_TEST_TOKEN</c> (test mode only, see <see cref="Rest.Endpoints"/>).</summary>
public sealed class TestTokenSource(string token, TimeProvider? clock = null) : ITokenSource
{
    readonly TimeProvider clock = clock ?? TimeProvider.System;

    public string Name => "test";

    public AzureToken Get(string? tenantId, string resource, CancellationToken ct) =>
        new(token, clock.GetUtcNow().AddHours(1));
}
