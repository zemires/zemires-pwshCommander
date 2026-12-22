// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Security.Cryptography;
using System.Text;

namespace PwshCommander.S3.Config;

/// <summary>How a profile gets credentials, in the AWS CLI's order (<see cref="AwsConfig"/> decides).</summary>
public enum ProfileKind { Environment, Role, WebIdentity, Sso, Login, Keys, Process, Unknown }

/// <summary>
/// A profile of the shared config: <see cref="Name"/> as AWS knows it, <see cref="DisplayName"/> as the S3: drive shows
/// it (one path segment). <see cref="Settings"/> holds the profile's keys, the credentials file's over the config
/// file's. <see cref="EndpointError"/> is set when the profile's <c>endpoint_url</c> cannot be used (not https and not
/// loopback): every request of the profile then fails with it.
/// </summary>
public sealed record AwsProfile(
    string Name,
    string DisplayName,
    ProfileKind Kind,
    string? Region,
    Uri? EndpointUrl,
    bool VirtualHosted,
    IReadOnlyDictionary<string, string> Settings,
    string? EndpointError = null)
{
    public const string EnvironmentName = "(environment)";

    public string? Get(string key) => Settings.TryGetValue(key, out var v) && v.Length > 0 ? v : null;

    /// <summary>The kind as shown in listings.</summary>
    public string KindText => Kind switch
    {
        ProfileKind.Environment => "environment",
        ProfileKind.Role => "role",
        ProfileKind.WebIdentity => "web identity",
        ProfileKind.Sso => "sso",
        ProfileKind.Login => "login",
        ProfileKind.Keys => "keys",
        ProfileKind.Process => "process",
        _ => "unknown",
    };
}

/// <summary>
/// The AWS shared config (<c>AWS_CONFIG_FILE</c>, default <c>%USERPROFILE%\.aws\config</c>) and credentials file
/// (<c>AWS_SHARED_CREDENTIALS_FILE</c>, default <c>%USERPROFILE%\.aws\credentials</c>), read only, never written.
/// <see cref="Current"/> is read again when either file or a relevant environment variable changed (checked at most once
/// a second). Reading needs no network and no credentials.
/// </summary>
public sealed class AwsConfig
{
    static readonly string[] EnvNames =
    [
        "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
        "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_PROFILE", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3", "USERPROFILE",
    ];

    static readonly object gate = new();
    static AwsConfig? current;
    static DateTimeOffset checkedAt;

    /// <summary>The config as it is now (re-read when something changed; at most one check a second).</summary>
    public static AwsConfig Current
    {
        get
        {
            lock (gate)
            {
                var now = DateTimeOffset.UtcNow;
                if (current != null && now - checkedAt < TimeSpan.FromSeconds(1)) return current;
                checkedAt = now;
                var env = ProcessEnvironment();
                var stamp = StampOf(env);
                if (current == null || current.Stamp != stamp) current = Load(env, stamp);
                return current;
            }
        }
    }

    /// <summary>Forces the next <see cref="Current"/> to check again (tests).</summary>
    internal static void Touch()
    {
        lock (gate) checkedAt = default;
    }

    internal static IReadOnlyDictionary<string, string?> ProcessEnvironment()
    {
        var env = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry e in Environment.GetEnvironmentVariables())
            env[(string)e.Key] = e.Value as string;
        return env;
    }

    /// <summary>Changes when the files or the variables change; holds no secret (a hash).</summary>
    public string Stamp { get; }

    public IReadOnlyList<AwsProfile> Profiles { get; }

    /// <summary><c>AWS_PROFILE</c>, if set.</summary>
    public string? DefaultProfile { get; }

    public string ConfigPath { get; }
    public string CredentialsPath { get; }

    readonly Dictionary<string, Dictionary<string, string>> config;

    AwsConfig(string stamp, IReadOnlyList<AwsProfile> profiles, string? defaultProfile, string configPath, string credentialsPath,
        Dictionary<string, Dictionary<string, string>> config)
    {
        Stamp = stamp;
        Profiles = profiles;
        DefaultProfile = defaultProfile;
        ConfigPath = configPath;
        CredentialsPath = credentialsPath;
        this.config = config;
    }

    static string Home(IReadOnlyDictionary<string, string?> env) =>
        env.GetValueOrDefault("USERPROFILE") is { Length: > 0 } h ? h : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    static string ConfigFile(IReadOnlyDictionary<string, string?> env) =>
        env.GetValueOrDefault("AWS_CONFIG_FILE") is { Length: > 0 } p ? Expand(p, env) : Path.Combine(Home(env), ".aws", "config");

    static string CredentialsFile(IReadOnlyDictionary<string, string?> env) =>
        env.GetValueOrDefault("AWS_SHARED_CREDENTIALS_FILE") is { Length: > 0 } p ? Expand(p, env) : Path.Combine(Home(env), ".aws", "credentials");

    static string Expand(string path, IReadOnlyDictionary<string, string?> env) =>
        path.StartsWith('~') ? Home(env) + path[1..] : Environment.ExpandEnvironmentVariables(path);

    internal static string StampOf(IReadOnlyDictionary<string, string?> env)
    {
        var sb = new StringBuilder();
        foreach (var file in new[] { ConfigFile(env), CredentialsFile(env) })
        {
            try
            {
                var fi = new FileInfo(file);
                sb.Append(file).Append('|').Append(fi.Exists ? $"{fi.LastWriteTimeUtc.Ticks}:{fi.Length}" : "-").Append('\n');
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
            {
                sb.Append(file).Append("|?\n");
            }
        }
        foreach (var n in EnvNames) sb.Append(n).Append('=').Append(env.GetValueOrDefault(n) ?? "").Append('\n');
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString())));
    }

    static string Read(string path)
    {
        try { return File.Exists(path) ? File.ReadAllText(path) : ""; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return ""; }
    }

    public static AwsConfig Load(IReadOnlyDictionary<string, string?> env) => Load(env, StampOf(env));

    static AwsConfig Load(IReadOnlyDictionary<string, string?> env, string stamp)
    {
        var configPath = ConfigFile(env);
        var credentialsPath = CredentialsFile(env);
        var config = IniFile.Parse(Read(configPath));
        var credentials = IniFile.Parse(Read(credentialsPath));

        // Profile name → (config keys, credentials keys), in file order: config first, then credentials-only ones.
        var order = new List<string>();
        var fromConfig = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
        var fromCreds = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
        foreach (var (section, keys) in config)
        {
            string? name = section == "default" ? "default" : section.StartsWith("profile ", StringComparison.Ordinal) ? section[8..].Trim() : null;
            if (string.IsNullOrEmpty(name)) continue;
            if (!fromConfig.ContainsKey(name)) order.Add(name);
            fromConfig[name] = keys;
        }
        foreach (var (section, keys) in credentials)
        {
            var name = section.StartsWith("profile ", StringComparison.Ordinal) ? section[8..].Trim() : section;
            if (name.Length == 0) continue;
            if (!fromConfig.ContainsKey(name) && !fromCreds.ContainsKey(name)) order.Add(name);
            fromCreds[name] = keys;
        }

        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var profiles = new List<AwsProfile>();
        if (env.GetValueOrDefault("AWS_ACCESS_KEY_ID") is { Length: > 0 })
        {
            used.Add(AwsProfile.EnvironmentName);
            var region = env.GetValueOrDefault("AWS_REGION") is { Length: > 0 } r ? r
                : env.GetValueOrDefault("AWS_DEFAULT_REGION") is { Length: > 0 } dr ? dr
                : fromConfig.GetValueOrDefault("default")?.GetValueOrDefault("region");
            var endpoint = env.GetValueOrDefault("AWS_ENDPOINT_URL_S3") is { Length: > 0 } e3 ? e3 : env.GetValueOrDefault("AWS_ENDPOINT_URL");
            var (uri, error) = Endpoint(endpoint);
            profiles.Add(new AwsProfile(AwsProfile.EnvironmentName, AwsProfile.EnvironmentName, ProfileKind.Environment, region, uri, false,
                new Dictionary<string, string>(), error));
        }

        foreach (var name in order.OrderBy(n => n == "default" ? 0 : 1).ThenBy(n => n, StringComparer.OrdinalIgnoreCase))
        {
            var c = fromConfig.GetValueOrDefault(name) ?? new Dictionary<string, string>();
            var k = fromCreds.GetValueOrDefault(name) ?? new Dictionary<string, string>();
            var settings = new Dictionary<string, string>(c, StringComparer.Ordinal);
            foreach (var (key, value) in k) settings[key] = value;
            var display = Unique(PathSafe(name), used);
            var (uri, error) = Endpoint(EndpointSetting(settings, config));
            var style = settings.GetValueOrDefault("s3.addressing_style");
            profiles.Add(new AwsProfile(name, display, KindOf(c, k), settings.GetValueOrDefault("region") is { Length: > 0 } reg ? reg : null,
                uri, string.Equals(style, "virtual", StringComparison.OrdinalIgnoreCase), settings, error));
        }

        return new AwsConfig(stamp, profiles, env.GetValueOrDefault("AWS_PROFILE") is { Length: > 0 } p ? p : null, configPath, credentialsPath, config);
    }

    /// <summary>The CLI's order for a named profile: an assumed role, web identity, SSO, a login session, keys in the
    /// credentials file, credential_process, keys in the config file.</summary>
    internal static ProfileKind KindOf(IReadOnlyDictionary<string, string> config, IReadOnlyDictionary<string, string> creds)
    {
        bool Has(string key) => (config.TryGetValue(key, out var v) && v.Length > 0) || (creds.TryGetValue(key, out var w) && w.Length > 0);
        if (Has("role_arn")) return ProfileKind.Role;
        if (Has("web_identity_token_file")) return ProfileKind.WebIdentity;
        if (Has("sso_session") || Has("sso_start_url")) return ProfileKind.Sso;
        if (Has("login_session")) return ProfileKind.Login;
        if (creds.TryGetValue("aws_access_key_id", out var id) && id.Length > 0) return ProfileKind.Keys;
        if (Has("credential_process")) return ProfileKind.Process;
        if (config.TryGetValue("aws_access_key_id", out var cid) && cid.Length > 0) return ProfileKind.Keys;
        return ProfileKind.Unknown;
    }

    /// <summary>The profile's S3 endpoint: <c>endpoint_url</c> in the profile's <c>s3</c> sub-section, then the
    /// profile's own, then its <c>services</c> section's <c>s3</c> one.</summary>
    static string? EndpointSetting(IReadOnlyDictionary<string, string> settings, Dictionary<string, Dictionary<string, string>> config)
    {
        if (settings.GetValueOrDefault("s3.endpoint_url") is { Length: > 0 } s) return s;
        if (settings.GetValueOrDefault("endpoint_url") is { Length: > 0 } e) return e;
        if (settings.GetValueOrDefault("services") is { Length: > 0 } svc &&
            config.TryGetValue("services " + svc, out var section) && section.GetValueOrDefault("s3.endpoint_url") is { Length: > 0 } u)
            return u;
        return null;
    }

    static (Uri? uri, string? error) Endpoint(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return (null, null);
        if (!Uri.TryCreate(value.Trim(), UriKind.Absolute, out var uri) || (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp))
            return (null, $"endpoint_url \"{value}\" is not an http(s) URL");
        if (uri.Scheme == Uri.UriSchemeHttp && !IsLoopback(uri))
            return (null, $"endpoint_url must be https (http only on this computer): {uri.GetLeftPart(UriPartial.Authority)}");
        return (uri, null);
    }

    public static bool IsLoopback(Uri uri) =>
        uri.Host == "127.0.0.1" || uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || uri.Host is "[::1]" or "::1";

    static readonly char[] Unsafe = ['\\', '/', ':', '*', '?'];

    /// <summary>A name as one path segment: <c>\ / : * ?</c> become <c>_</c>.</summary>
    public static string PathSafe(string name) =>
        name.IndexOfAny(Unsafe) < 0 ? name : string.Concat(name.Select(c => Array.IndexOf(Unsafe, c) >= 0 ? '_' : c));

    static string Unique(string name, HashSet<string> used)
    {
        var candidate = name;
        for (var i = 2; !used.Add(candidate); i++) candidate = $"{name} ({i})";
        return candidate;
    }

    /// <summary>The profile shown under that folder name (case-insensitive), or null.</summary>
    public AwsProfile? Find(string displayName) =>
        Profiles.FirstOrDefault(p => p.DisplayName.Equals(displayName, StringComparison.OrdinalIgnoreCase));

    /// <summary>The profile of that AWS name (exact, as <c>source_profile</c> names it), or null.</summary>
    public AwsProfile? ByName(string name) =>
        Profiles.FirstOrDefault(p => p.Kind != ProfileKind.Environment && p.Name.Equals(name, StringComparison.Ordinal));

    /// <summary>An <c>[sso-session name]</c> section's keys, or null.</summary>
    public IReadOnlyDictionary<string, string>? SsoSession(string name) =>
        config.TryGetValue("sso-session " + name, out var s) ? s : null;
}
