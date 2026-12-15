namespace PwshCommander.Azure.Auth;

/// <summary>An access token and when it expires. Never print <see cref="Value"/>.</summary>
public readonly record struct AzureToken(string Value, DateTimeOffset ExpiresOn)
{
    public override string ToString() => $"AzureToken (expires {ExpiresOn:o})";
}

/// <summary>Somewhere to get tokens from: Az (through the helper process), the Azure CLI, a test token.</summary>
public interface ITokenSource
{
    string Name { get; }

    /// <summary>A token for <paramref name="resource"/> in the tenant (null: the sign-in's home tenant).
    /// Throws <see cref="TokenUnavailableException"/> when the source has no sign-in.</summary>
    AzureToken Get(string? tenantId, string resource, CancellationToken ct);
}

/// <summary>A source cannot give a token (not installed, not signed in). The reason never holds a token.</summary>
public sealed class TokenUnavailableException(string reason) : Exception(reason);

/// <summary>Every source failed for a tenant: the message says how to sign in.</summary>
public sealed class AzureSignInException(string tenantLabel)
    : Exception($"Azure sign-in for {tenantLabel} has expired or is missing: run Connect-AzAccount -Tenant {tenantLabel} (or az login --tenant {tenantLabel}), then Ctrl+R.")
{
    public string TenantLabel { get; } = tenantLabel;

    /// <summary>Why each source failed ("Az: …", "Azure CLI: …"), for diagnostics; not part of the message.</summary>
    public IReadOnlyList<string> Reasons { get; init; } = Array.Empty<string>();
}
