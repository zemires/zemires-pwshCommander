// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Text;
using System.Text.Json;
using PwshCommander.S3.Auth;

namespace PwshCommander.S3.Rest;

/// <summary>STS AssumeRole (signed with the source credentials) and the SSO portal's GetRoleCredentials (bearer token,
/// unsigned), for the credential sources.</summary>
public sealed class StsClient(AwsHttp http, Uri? testUrl, TimeProvider clock)
{
    public static StsClient Shared { get; } = new(AwsHttp.Shared, Endpoints.TestUrl, TimeProvider.System);

    public AwsCredentials AssumeRole(string region, AwsCredentials source, string roleArn, string sessionName, string? externalId,
        int? durationSeconds, string label, CancellationToken ct)
    {
        var form = new List<KeyValuePair<string, string?>>
        {
            new("Action", "AssumeRole"),
            new("Version", "2011-06-15"),
            new("RoleArn", roleArn),
            new("RoleSessionName", sessionName),
        };
        if (!string.IsNullOrEmpty(externalId)) form.Add(new("ExternalId", externalId));
        if (durationSeconds is { } d) form.Add(new("DurationSeconds", d.ToString(CultureInfo.InvariantCulture)));
        var body = Encoding.UTF8.GetBytes(SigV4.CanonicalQuery(form));
        var url = Endpoints.Sts(region, testUrl);
        using var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = new ByteArrayContent(body) };
        const string type = "application/x-www-form-urlencoded; charset=utf-8";
        req.Content.Headers.TryAddWithoutValidation("Content-Type", type);
        var headers = new Dictionary<string, string> { ["content-type"] = type };
        SigV4.Sign(req, headers, source, region, "sts", SigV4.Sha256Hex(body), clock.GetUtcNow());
        using var r = http.Execute(req, AwsHttp.RequestTimeout, ct);
        using var s = r.Content.ReadAsStream(ct);
        if (!r.IsSuccessStatusCode)
        {
            using var sr = new StreamReader(s);
            var (code, message, _) = S3Exception.ParseBody(sr.ReadToEnd());
            throw new CredentialUnavailableException($"AssumeRole {roleArn} failed: {code ?? ((int)r.StatusCode).ToString(CultureInfo.InvariantCulture)}{(message != null ? ": " + message : "")}");
        }
        var (id, secret, token, exp) = S3Xml.ParseStsCredentials(s);
        return new AwsCredentials(id, secret, token, exp, label);
    }

    public AwsCredentials GetRoleCredentials(string ssoRegion, string accountId, string roleName, string accessToken, string label, CancellationToken ct)
    {
        var query = SigV4.CanonicalQuery([new("account_id", accountId), new("role_name", roleName)]);
        var url = AwsHttp.Exact(Endpoints.SsoPortal(ssoRegion, testUrl).AbsoluteUri.TrimEnd('/') + "/federation/credentials?" + query);
        using var req = new HttpRequestMessage(HttpMethod.Get, url);
        req.Headers.TryAddWithoutValidation("x-amz-sso_bearer_token", accessToken);
        using var r = http.Execute(req, AwsHttp.RequestTimeout, ct);
        var text = r.Content.ReadAsStringAsync(ct).GetAwaiter().GetResult();
        if ((int)r.StatusCode is 401 or 403)
            throw new CredentialUnavailableException("the SSO session was refused (expired or signed out)", needsCli: true);
        if (!r.IsSuccessStatusCode)
            throw new CredentialUnavailableException($"GetRoleCredentials failed: {(int)r.StatusCode}");
        using var doc = JsonDocument.Parse(text);
        if (!doc.RootElement.TryGetProperty("roleCredentials", out var c))
            throw new CredentialUnavailableException("GetRoleCredentials gave no credentials");
        string Str(string n) => c.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
        var expMs = c.TryGetProperty("expiration", out var e) && e.TryGetInt64(out var ms) ? ms : 0;
        var id = Str("accessKeyId");
        if (id.Length == 0) throw new CredentialUnavailableException("GetRoleCredentials gave no credentials");
        return new AwsCredentials(id, Str("secretAccessKey"), Str("sessionToken"),
            expMs > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(expMs) : clock.GetUtcNow().AddMinutes(15), label);
    }
}
