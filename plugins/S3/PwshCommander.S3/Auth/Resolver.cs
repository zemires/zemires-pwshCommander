// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using PwshCommander.S3.Config;
using PwshCommander.S3.Rest;

namespace PwshCommander.S3.Auth;

/// <summary>
/// Credentials for a profile, as the AWS CLI would get them: natively for environment variables, keys, <c>aws login</c>
/// and SSO caches (while they are valid), <c>credential_process</c> and roles assumed from another profile; through
/// <c>aws configure export-credentials</c> for the rest (refreshing a login or SSO session, MFA roles, web identity).
/// Nothing here prompts or opens a browser: a failure becomes an <see cref="AwsSignInException"/> naming the command
/// to run in the terminal.
/// </summary>
public sealed partial class Resolver
{
    public static readonly TimeSpan ProcessTimeout = TimeSpan.FromSeconds(30);
    /// <summary>A cached token or credential with less than this left counts as expired.</summary>
    static readonly TimeSpan Margin = TimeSpan.FromSeconds(60);
    const int MaxRoleDepth = 5;

    static readonly Lazy<Resolver> shared = new(() => new Resolver(StsClient.Shared, TimeProvider.System, AwsConfig.ProcessEnvironment));

    public static Resolver Shared => shared.Value;

    readonly StsClient sts;
    readonly TimeProvider clock;
    readonly Func<IReadOnlyDictionary<string, string?>> environment;

    /// <summary>Finds the AWS CLI (tests replace it).</summary>
    internal Func<string?> FindCli { get; init; } = FindAwsCli;

    public Resolver(StsClient sts, TimeProvider clock, Func<IReadOnlyDictionary<string, string?>> environment)
    {
        this.sts = sts;
        this.clock = clock;
        this.environment = environment;
    }

    string Home()
    {
        var env = environment();
        return env.GetValueOrDefault("USERPROFILE") is { Length: > 0 } h ? h : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    }

    // ---- resolution

    public AwsCredentials Resolve(AwsProfile p, AwsConfig cfg, CancellationToken ct) => Resolve(p, cfg, ct, []);

    AwsCredentials Resolve(AwsProfile p, AwsConfig cfg, CancellationToken ct, List<string> chain)
    {
        var reasons = new List<string>();
        var cliMayHelp = p.Kind is ProfileKind.Login or ProfileKind.Sso or ProfileKind.Role or ProfileKind.WebIdentity or ProfileKind.Unknown;
        try
        {
            return p.Kind switch
            {
                ProfileKind.Environment => FromEnvironment(),
                ProfileKind.Keys => FromKeys(p),
                ProfileKind.Login => FromLoginCache(p),
                ProfileKind.Sso => FromSso(p, cfg, ct),
                ProfileKind.Process => FromProcess(p, ct),
                ProfileKind.Role => FromRole(p, cfg, ct, chain),
                _ => throw new CredentialUnavailableException("this kind of profile is resolved by the AWS CLI", needsCli: true),
            };
        }
        catch (CredentialUnavailableException e)
        {
            reasons.Add(e.Message);
            if (!cliMayHelp && !e.NeedsCli) throw SignIn(p, e.Message, reasons, cliMissing: false);
        }
        catch (AwsSignInException e) when (p.Kind == ProfileKind.Role)
        {
            // The source profile failed; the CLI may still get the role (it refreshes the source's session).
            reasons.Add(e.Message);
        }
        catch (S3Exception e)
        {
            reasons.Add(e.Message);
        }

        // The AWS CLI's own resolution (and refresh) of the profile.
        var cli = FindCli();
        if (p.Kind == ProfileKind.Environment || cli == null)
            throw SignIn(p, reasons.LastOrDefault() ?? "", reasons, cliMissing: cli == null && p.Kind != ProfileKind.Environment);
        try
        {
            return FromCli(cli, p, ct);
        }
        catch (CredentialUnavailableException e)
        {
            reasons.Add("AWS CLI: " + e.Message);
            throw SignIn(p, e.Message, reasons, cliMissing: false);
        }
    }

    /// <summary>The message for a profile without credentials: what to run for its kind, then Ctrl+R.</summary>
    internal static AwsSignInException SignIn(AwsProfile p, string reason, List<string> reasons, bool cliMissing)
    {
        var n = Arg(p.Name);
        var msg = p.Kind switch
        {
            ProfileKind.Sso => $"AWS sign-in for profile {p.Name} has expired or is missing: run aws sso login --profile {n}, then Ctrl+R.",
            ProfileKind.Login => $"AWS sign-in for profile {p.Name} has expired or is missing: run aws login --profile {n} (or Invoke-AWSLogin -ProfileName {n}), then Ctrl+R.",
            ProfileKind.Role when p.Get("mfa_serial") != null =>
                $"AWS profile {p.Name} needs an MFA code: run aws sts get-caller-identity --profile {n} in the terminal, then Ctrl+R.",
            ProfileKind.Role => $"AWS profile {p.Name} could not assume its role ({Trim(reason)}): check the role and its source profile, then Ctrl+R.",
            ProfileKind.Keys => $"AWS profile {p.Name} has no usable access key ({Trim(reason)}): run aws configure --profile {n}, then Ctrl+R.",
            ProfileKind.Process => $"credential_process of AWS profile {p.Name} failed: {Trim(reason)}",
            ProfileKind.Environment => $"The AWS credentials in the environment are incomplete ({Trim(reason)}): set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN for temporary ones), then Ctrl+R.",
            _ => $"AWS profile {p.Name} has no credentials ({Trim(reason)}): run aws configure sso --profile {n} or aws login --profile {n}, then Ctrl+R.",
        };
        if (cliMissing) msg += " This profile needs the AWS CLI v2 (winget install Amazon.AWSCLI).";
        return new AwsSignInException(p.Name, msg) { Reasons = reasons.Select(r => HiddenProcess.Summary(r, 5)).ToList() };
    }

    static string Trim(string s)
    {
        s = HiddenProcess.Summary(s);
        return s.TrimEnd('.', ' ');
    }

    [GeneratedRegex(@"^[A-Za-z0-9._@+=,\-]+$")]
    private static partial Regex PlainName();

    /// <summary>A profile name as a PowerShell argument (quoted when it is not plain).</summary>
    public static string Arg(string name) => PlainName().IsMatch(name) ? name : "'" + name.Replace("'", "''") + "'";

    // ---- sources

    AwsCredentials FromEnvironment()
    {
        var env = environment();
        var id = env.GetValueOrDefault("AWS_ACCESS_KEY_ID");
        var secret = env.GetValueOrDefault("AWS_SECRET_ACCESS_KEY");
        if (string.IsNullOrEmpty(id)) throw new CredentialUnavailableException("AWS_ACCESS_KEY_ID is not set");
        if (string.IsNullOrEmpty(secret)) throw new CredentialUnavailableException("AWS_SECRET_ACCESS_KEY is not set");
        var token = env.GetValueOrDefault("AWS_SESSION_TOKEN");
        return new AwsCredentials(id, secret, string.IsNullOrEmpty(token) ? null : token, null, "environment");
    }

    static AwsCredentials FromKeys(AwsProfile p)
    {
        var id = p.Get("aws_access_key_id");
        var secret = p.Get("aws_secret_access_key");
        if (id == null) throw new CredentialUnavailableException("aws_access_key_id is missing");
        if (secret == null) throw new CredentialUnavailableException("aws_secret_access_key is missing");
        return new AwsCredentials(id, secret, p.Get("aws_session_token"), null, "keys");
    }

    /// <summary><c>aws login</c>: the short-term credentials cached in <c>&lt;sha256 of login_session&gt;.json</c> while they
    /// are valid; refreshing them is the CLI's job.</summary>
    AwsCredentials FromLoginCache(AwsProfile p)
    {
        var session = p.Get("login_session") ?? throw new CredentialUnavailableException("login_session is missing", needsCli: true);
        var env = environment();
        var dir = env.GetValueOrDefault("AWS_LOGIN_CACHE_DIRECTORY") is { Length: > 0 } d ? d : Path.Combine(Home(), ".aws", "login", "cache");
        var file = Path.Combine(dir, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(session))).ToLowerInvariant() + ".json");
        var json = ReadJson(file) ?? throw new CredentialUnavailableException("no cached aws login session", needsCli: true);
        using var doc = json;
        if (!doc.RootElement.TryGetProperty("accessToken", out var t) || t.ValueKind != JsonValueKind.Object)
            throw new CredentialUnavailableException("the aws login cache has an unknown layout", needsCli: true);
        var id = Str(t, "accessKeyId");
        var secret = Str(t, "secretAccessKey");
        var expires = Time(Str(t, "expiresAt"));
        if (id.Length == 0 || secret.Length == 0 || expires == null)
            throw new CredentialUnavailableException("the aws login cache has an unknown layout", needsCli: true);
        if (expires.Value - clock.GetUtcNow() < Margin)
            throw new CredentialUnavailableException("the cached aws login credentials have expired", needsCli: true);
        var token = Str(t, "sessionToken");
        return new AwsCredentials(id, secret, token.Length > 0 ? token : null, expires, "aws login");
    }

    /// <summary>IAM Identity Center: the cached access token (named by the SHA-1 of the sso-session's name, or of the
    /// start URL for a legacy profile) while valid → GetRoleCredentials.</summary>
    AwsCredentials FromSso(AwsProfile p, AwsConfig cfg, CancellationToken ct)
    {
        string? region, key;
        if (p.Get("sso_session") is { } sessionName)
        {
            var session = cfg.SsoSession(sessionName) ?? throw new CredentialUnavailableException($"[sso-session {sessionName}] is missing");
            region = session.GetValueOrDefault("sso_region");
            key = sessionName;
        }
        else
        {
            region = p.Get("sso_region");
            key = p.Get("sso_start_url");
        }
        var account = p.Get("sso_account_id");
        var role = p.Get("sso_role_name");
        if (string.IsNullOrEmpty(region) || string.IsNullOrEmpty(key) || account == null || role == null)
            throw new CredentialUnavailableException("the SSO settings are incomplete (sso_region, sso_account_id, sso_role_name)", needsCli: true);
        if (!Endpoints.ValidRegion(region)) throw new CredentialUnavailableException($"sso_region \"{region}\" is not a region");
        var file = Path.Combine(Home(), ".aws", "sso", "cache",
            Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant() + ".json");
        using var doc = ReadJson(file) ?? throw new CredentialUnavailableException("no cached SSO session", needsCli: true);
        var token = Str(doc.RootElement, "accessToken");
        var expires = Time(Str(doc.RootElement, "expiresAt"));
        if (token.Length == 0 || expires == null || expires.Value - clock.GetUtcNow() < Margin)
            throw new CredentialUnavailableException("the cached SSO session has expired", needsCli: true);
        return sts.GetRoleCredentials(region, account, role, token, "sso", ct);
    }

    AwsCredentials FromProcess(AwsProfile p, CancellationToken ct)
    {
        var line = p.Get("credential_process") ?? throw new CredentialUnavailableException("credential_process is empty");
        var parts = HiddenProcess.Split(line);
        if (parts.Count == 0) throw new CredentialUnavailableException("credential_process is empty");
        var r = HiddenProcess.Run(parts[0], parts.Skip(1), ProcessTimeout, null, ct);
        if (r.ExitCode != 0)
        {
            var err = HiddenProcess.Summary(r.Stderr);
            throw new CredentialUnavailableException($"{Path.GetFileName(parts[0])} exited with code {r.ExitCode}{(err.Length > 0 ? ": " + err : "")}");
        }
        return ParseProcessJson(r.Stdout, "credential_process");
    }

    /// <summary>The JSON of <c>credential_process</c> and <c>aws configure export-credentials</c> (Version 1).</summary>
    internal static AwsCredentials ParseProcessJson(string json, string label)
    {
        JsonDocument doc;
        try { doc = JsonDocument.Parse(json); }
        catch (JsonException) { throw new CredentialUnavailableException($"{label} did not write JSON"); }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("Version", out var v) || v.ValueKind != JsonValueKind.Number || v.GetInt32() != 1)
                throw new CredentialUnavailableException($"{label} must write JSON with \"Version\": 1");
            var id = Str(root, "AccessKeyId");
            var secret = Str(root, "SecretAccessKey");
            if (id.Length == 0 || secret.Length == 0) throw new CredentialUnavailableException($"{label} gave no AccessKeyId or SecretAccessKey");
            var token = Str(root, "SessionToken");
            var exp = Str(root, "Expiration");
            return new AwsCredentials(id, secret, token.Length > 0 ? token : null, exp.Length > 0 ? Time(exp) : null, label);
        }
    }

    AwsCredentials FromRole(AwsProfile p, AwsConfig cfg, CancellationToken ct, List<string> chain)
    {
        if (p.Get("mfa_serial") != null) throw new CredentialUnavailableException("the role needs an MFA code", needsCli: true);
        var sourceName = p.Get("source_profile");
        if (sourceName == null) throw new CredentialUnavailableException("credential_source is resolved by the AWS CLI", needsCli: true);
        var roleArn = p.Get("role_arn")!;
        if (chain.Contains(p.Name, StringComparer.Ordinal) || chain.Count >= MaxRoleDepth)
            throw new CredentialUnavailableException($"source_profile loops: {string.Join(" → ", chain.Append(p.Name))}");
        // A profile whose source is itself and has keys (the CLI allows that): its own keys.
        var source = sourceName == p.Name
            ? FromKeys(p)
            : Resolve(cfg.ByName(sourceName) ?? throw new CredentialUnavailableException($"source_profile {sourceName} does not exist"),
                cfg, ct, [.. chain, p.Name]);
        var region = p.Region is { } r && Endpoints.ValidRegion(r) ? r : Endpoints.DefaultRegion;
        int? duration = int.TryParse(p.Get("duration_seconds"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var d) ? d : null;
        var session = p.Get("role_session_name") ?? $"pwshCommander-{clock.GetUtcNow().ToUnixTimeSeconds()}";
        return sts.AssumeRole(region, source, roleArn, session, p.Get("external_id"), duration, "role", ct);
    }

    AwsCredentials FromCli(string cli, AwsProfile p, CancellationToken ct)
    {
        // aws.cmd runs through cmd.exe, which re-parses its command line: only plain names go there.
        if (cli.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) && !PlainName().IsMatch(p.Name))
            throw new CredentialUnavailableException("the profile's name cannot be passed to aws.cmd");
        var r = HiddenProcess.Run(cli, ["configure", "export-credentials", "--profile", p.Name, "--format", "process"], ProcessTimeout,
            new Dictionary<string, string> { ["AWS_PAGER"] = "", ["AWS_CLI_AUTO_PROMPT"] = "off" }, ct);
        if (r.ExitCode != 0)
        {
            var err = HiddenProcess.Summary(r.Stderr);
            throw new CredentialUnavailableException(err.Length > 0 ? err : $"aws exited with code {r.ExitCode}");
        }
        return ParseProcessJson(r.Stdout, "aws configure export-credentials");
    }

    /// <summary>The AWS CLI on PATH as a shell finds it: the first folder holding aws.exe or aws.cmd (the exe first).</summary>
    internal static string? FindAwsCli()
    {
        var dirs = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries);
        foreach (var dir in dirs)
            foreach (var name in new[] { "aws.exe", "aws.cmd" })
            {
                try
                {
                    var p = Path.Combine(dir.Trim().Trim('"'), name);
                    if (File.Exists(p)) return p;
                }
                catch (ArgumentException) { }
            }
        return null;
    }

    // ---- helpers

    static JsonDocument? ReadJson(string file)
    {
        try { return File.Exists(file) ? JsonDocument.Parse(File.ReadAllText(file)) : null; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    static string Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";

    static DateTimeOffset? Time(string s) =>
        DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;
}
