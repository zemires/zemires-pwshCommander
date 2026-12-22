// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.S3.Auth;

/// <summary>
/// AWS credentials, held in memory only. <see cref="ToString"/> shows where they came from and the last four characters
/// of the key id, never the secret or the session token, so a credential that reaches output or a message gives
/// nothing away. <see cref="Expiration"/> is null for long-term keys.
/// </summary>
public sealed record AwsCredentials(string AccessKeyId, string SecretAccessKey, string? SessionToken, DateTimeOffset? Expiration, string Source)
{
    public override string ToString() =>
        $"AwsCredentials({Source}, ****{(AccessKeyId.Length > 4 ? AccessKeyId[^4..] : "")})";
}

/// <summary>A source could not give credentials. <see cref="NeedsCli"/>: the AWS CLI may (an expired SSO or login
/// session it can refresh, an MFA role it has cached).</summary>
public sealed class CredentialUnavailableException(string reason, bool needsCli = false) : Exception(reason)
{
    public bool NeedsCli { get; } = needsCli;
}

/// <summary>No credentials for a profile: the message names the profile and what to run, then Ctrl+R.</summary>
public sealed class AwsSignInException(string profile, string message) : Exception(message)
{
    public string Profile { get; } = profile;

    /// <summary>Why each source failed (shown with -Verbose; already free of secrets).</summary>
    public IReadOnlyList<string> Reasons { get; init; } = [];
}
