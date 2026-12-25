// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Rest;

namespace PwshCommander.Azure.Connections;

/// <summary>How a saved connection gets in.</summary>
public enum ConnectionAccess { Sas, AccountKey, SignIn, Anonymous }

/// <summary>
/// A saved connection to a storage account, or with <see cref="Container"/> to one container of it, shown as
/// <c>Az:\#&lt;name&gt;</c>. Made from a URL or a connection string by <see cref="Create"/>, whose errors never
/// repeat the input. The secret (a SAS or an account key) is not reachable from PowerShell.
/// </summary>
public sealed partial class AzureConnection
{
    public string Name { get; private init; } = "";
    public string Path => "Az:\\#" + Name;
    public string Account { get; private init; } = "";
    public string? Container { get; private init; }
    public ConnectionAccess Access { get; private init; }
    /// <summary>The blob endpoint, never with a query.</summary>
    public Uri Endpoint { get; private init; } = null!;
    public string? Tenant { get; private init; }
    /// <summary>When the SAS ends (local time), if it says so.</summary>
    public DateTime? Expires { get; private init; }

    string? secret;

    public override string ToString() => Path;

    // ---- names

    [GeneratedRegex(@"^[\p{L}\p{Nd}_][\p{L}\p{Nd}_ .()\-]{0,62}$")]
    private static partial Regex ValidName();

    /// <summary>The name without a leading <c>#</c> (or a whole <c>Az:\#name</c>); throws when it cannot be one.</summary>
    public static string CheckName(string? name)
    {
        var n = PlainName(name);
        if (!ValidName().IsMatch(n) || n.EndsWith(' ') || n.EndsWith('.'))
            throw new ArgumentException("A connection's name has up to 63 letters, digits, spaces and _ . ( ) -, and starts with a letter or digit.");
        if (Emulator.IsReserved(n)) throw new ArgumentException($"The name \"{n}\" is reserved for the local storage emulator.");
        return n;
    }

    internal static string PlainName(string? name)
    {
        var n = (name ?? "").Trim();
        if (n.StartsWith("Az:", StringComparison.OrdinalIgnoreCase)) n = n[3..].Trim('\\', '/');
        return n.StartsWith('#') ? n[1..] : n;
    }

    // ---- from a URL or connection string

    static ArgumentException Bad(string message) => new(message);

    /// <summary>
    /// A connection from what the user gave: an account or container URL, with or without a SAS, or a connection
    /// string. Without a SAS or key a container is read anonymously and an account with the Entra sign-in;
    /// <paramref name="signIn"/> and <paramref name="anonymous"/> choose.
    /// </summary>
    public static AzureConnection Create(string name, string? input, string? container = null, string? tenant = null, bool signIn = false, bool anonymous = false)
    {
        name = CheckName(name);
        var text = (input ?? "").Trim().Trim('"', '\'').Trim();
        if (text.Length == 0) throw Bad("No URL or connection string was given.");
        if (signIn && anonymous) throw Bad("Choose the sign-in or anonymous access, not both.");
        container = string.IsNullOrWhiteSpace(container) ? null : container.Trim();
        tenant = string.IsNullOrWhiteSpace(tenant) ? null : tenant.Trim();

        Uri endpoint;
        string account;
        string? sas = null, key = null, inUrl = null;
        if (text.StartsWith("http:", StringComparison.OrdinalIgnoreCase) || text.StartsWith("https:", StringComparison.OrdinalIgnoreCase))
            (endpoint, account, inUrl, sas) = FromUrl(text);
        else
            (endpoint, account, inUrl, sas, key) = FromConnectionString(text);
        if (container != null && inUrl != null && container != inUrl) throw Bad("The URL or connection string already names another container.");
        container ??= inUrl;
        if (container is { } c && (c.IndexOfAny(['\\', '/', '?', '#', ':', '*']) >= 0 || c is "." or "..")) throw Bad("That is not the name of a container.");

        ConnectionAccess access;
        DateTimeOffset? expires = null;
        if (key != null || sas != null)
        {
            if (signIn || anonymous) throw Bad("The input holds a key or a SAS: leave out the choice of the sign-in or anonymous access.");
            access = key != null ? ConnectionAccess.AccountKey : ConnectionAccess.Sas;
            if (sas != null) expires = CheckSas(sas, container != null);
        }
        else if (anonymous || (container != null && !signIn && tenant == null))
        {
            if (container == null) throw Bad("Anonymous access works on one container: give the container's URL.");
            access = ConnectionAccess.Anonymous;
        }
        else access = ConnectionAccess.SignIn;
        if (tenant != null && access != ConnectionAccess.SignIn) throw Bad("A tenant is only used with the sign-in.");

        var made = new AzureConnection
        {
            Name = name, Account = account, Container = container, Access = access, Endpoint = endpoint, Tenant = tenant,
            Expires = expires?.LocalDateTime, secret = key ?? sas,
        };
        made.Validate();
        return made;
    }

    /// <summary>What must hold for every connection, new or read back from the vault.</summary>
    void Validate()
    {
        var loopback = Endpoints.IsLoopback(Endpoint);
        if (Endpoint.Scheme != Uri.UriSchemeHttps && !loopback) throw Bad("Only https addresses can be saved (http only on this PC).");
        // An Entra token opens everything the user may do in Azure Storage: it goes to Azure's own hosts only.
        if (Access == ConnectionAccess.SignIn && !IsAzureStorage(Endpoint))
            throw Bad($"The sign-in is only used with Azure Storage addresses (…blob.core.windows.net), not with {Endpoint.Host}.");
        if (Access == ConnectionAccess.AccountKey)
        {
            var bytes = new byte[secret!.Length];
            if (secret.Length == 0 || !Convert.TryFromBase64String(secret, bytes, out _)) throw Bad("The account key is not valid Base64.");
        }
    }

    static readonly string[] StorageSuffixes = [".core.windows.net", ".storage.azure.net", ".core.chinacloudapi.cn", ".core.usgovcloudapi.net"];

    /// <summary>A host of Azure Storage itself over https on its own port, not a custom domain.</summary>
    internal static bool IsAzureStorage(Uri uri) =>
        uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort &&
        StorageSuffixes.Any(s => uri.Host.EndsWith(s, StringComparison.OrdinalIgnoreCase));

    static Uri ParseUrl(string text)
    {
        if (!Uri.TryCreate(text, UriKind.Absolute, out var url) || url.Host.Length == 0) throw Bad("The URL cannot be read.");
        if (url.Scheme != Uri.UriSchemeHttps && url.Scheme != Uri.UriSchemeHttp) throw Bad("Only https addresses can be saved (http only on this PC).");
        if (url.UserInfo.Length > 0 || url.Fragment.Length > 0) throw Bad("The URL must not have a user name or a # part.");
        if (Regex.IsMatch(url.Host, @"\.(file|queue|table|dfs|web)\.", RegexOptions.IgnoreCase)) throw Bad("Only the Blob service is supported: use the blob URL of the account (….blob.core.windows.net).");
        return url;
    }

    /// <summary>The account's name comes first in the path instead of the host (the emulator, an IP address).</summary>
    static bool AccountInPath(Uri url) => Endpoints.IsLoopback(url) || url.HostNameType is UriHostNameType.IPv4 or UriHostNameType.IPv6;

    static (Uri Endpoint, string Account, string? Container, string? Sas) FromUrl(string text)
    {
        var url = ParseUrl(text);
        var segments = url.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries).Select(Uri.UnescapeDataString).ToList();
        string account;
        Uri endpoint;
        var root = url.GetLeftPart(UriPartial.Authority) + "/";
        if (AccountInPath(url))
        {
            if (segments.Count == 0) throw Bad("The URL must name the account: http://127.0.0.1:<port>/<account>.");
            account = segments[0];
            segments.RemoveAt(0);
            endpoint = new Uri(root + Uri.EscapeDataString(account));
        }
        else
        {
            account = url.Host.Split('.')[0];
            endpoint = new Uri(root);
        }
        if (segments.Count > 1) throw Bad("The URL names a blob or folder: give the URL of the container or the account.");
        string? sas = null;
        if (url.Query.Length > 1)
        {
            sas = CleanSas(url.Query);
            if (!SasInfo.Parse(sas).Signed) throw Bad("The URL has a query without a signature (sig=): it is not a complete SAS URL.");
        }
        return (endpoint, account, segments.Count == 1 ? segments[0] : null, sas);
    }

    /// <summary>The SAS without <c>?</c> and without the parameters of a request some tools leave in the URL.</summary>
    static string CleanSas(string query) => string.Join('&', SasInfo.Parameters(query)
        .Where(p => p.Name.ToLowerInvariant() is not ("restype" or "comp" or "prefix" or "delimiter")).Select(p => p.Raw));

    static (Uri Endpoint, string Account, string? Container, string? Sas, string? Key) FromConnectionString(string text)
    {
        var parts = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var part in text.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var i = part.IndexOf('=');
            if (i <= 0) throw Bad("This is neither a URL nor a connection string (name=value;name=value).");
            parts[part[..i].Trim()] = part[(i + 1)..].Trim();
        }
        string? At(string name) => parts.TryGetValue(name, out var v) && v.Length > 0 ? v : null;

        if (At("UseDevelopmentStorage") is { } dev && dev.Equals("true", StringComparison.OrdinalIgnoreCase))
            throw Bad("The local storage emulator needs no connection: open Az:\\#emulator (or Az:\\#emulator-<port>).");
        var container = At("ContainerName");
        var account = At("AccountName");
        var key = At("AccountKey");
        var sas = At("SharedAccessSignature") is { } s ? CleanSas(s) : null;
        if (key != null && sas != null) throw Bad("The connection string has both an account key and a SAS.");
        if (sas != null && !SasInfo.Parse(sas).Signed) throw Bad("The SharedAccessSignature has no signature (sig=).");
        if (key != null && account == null) throw Bad("The connection string has an AccountKey but no AccountName.");

        Uri endpoint;
        if (At("BlobEndpoint") is { } blob)
        {
            var (e, inEndpoint, inUrl, query) = FromUrl(blob);
            if (inUrl != null || query != null) throw Bad("The BlobEndpoint must be the address of the account only.");
            endpoint = e;
            account ??= inEndpoint;
        }
        else
        {
            if (account == null) throw Bad("The connection string needs an AccountName or a BlobEndpoint.");
            if (!Regex.IsMatch(account, "^[A-Za-z0-9-]{1,63}$")) throw Bad("The AccountName is not the name of a storage account.");
            var scheme = At("DefaultEndpointsProtocol") ?? "https";
            (endpoint, _, _, _) = FromUrl($"{scheme}://{account}.blob.{At("EndpointSuffix") ?? "core.windows.net"}/");
        }
        return (endpoint, account, container, sas, key);
    }

    /// <summary>Refuses a SAS that cannot list what the connection shows; returns when it expires.</summary>
    static DateTimeOffset? CheckSas(string sas, bool container)
    {
        var i = SasInfo.Parse(sas);
        if (i.IsAccountSas && !i.Services!.Contains('b')) throw Bad("The SAS is not for the Blob service (ss has no b).");
        if (!i.IsAccountSas && i.Resource is "b" or "bs" or "bv" or "d")
            throw Bad("The SAS is for a single blob or directory: a SAS for the container or the account is needed.");
        if (!container)
        {
            if (!i.IsAccountSas) throw Bad("The SAS is for one container: give the URL of the container (or -Container).");
            if (i.ResourceTypes?.Contains('s') != true) throw Bad("The account SAS cannot list containers: it needs the resource type Service (srt with s), or give the URL of one container.");
        }
        else if (i.IsAccountSas && i.ResourceTypes?.Contains('c') != true) throw Bad("The account SAS cannot list blobs: it needs the resource type Container (srt with c).");
        // With a stored access policy the permissions may be in the policy.
        if (!i.Policy && i.Permissions?.Contains('l') != true) throw Bad("The SAS cannot list: it needs the permission List (sp with l).");
        return i.Expires;
    }

    // ---- use

    /// <summary>The connection's account for the blob client. No credential: the Entra token of <see cref="Tenant"/>.</summary>
    internal AccountInfo ToAccount()
    {
        var folder = "#" + Name;
        return new AccountInfo(Account, "", Endpoint, "", "", "", false)
        {
            Connection = folder,
            Credential = Access switch
            {
                ConnectionAccess.Sas => new SasCredential(folder, secret!),
                ConnectionAccess.AccountKey => new SharedKeyCredential(folder, Account, secret!),
                ConnectionAccess.Anonymous => new AnonymousCredential(folder),
                _ => null,
            },
        };
    }

    // ---- the entry in the vault (JSON)

    sealed record Stored(int V, string Url, string Account, string? Container, string? Tenant, string Access, string? Secret);

    static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    internal byte[] Serialize() =>
        JsonSerializer.SerializeToUtf8Bytes(new Stored(1, Endpoint.AbsoluteUri, Account, Container, Tenant, Access.ToString(), secret), Json);

    /// <summary>The connection of an entry; throws when it is damaged (the message holds nothing of it).</summary>
    internal static AzureConnection Deserialize(string name, byte[] entry)
    {
        try
        {
            var s = JsonSerializer.Deserialize<Stored>(entry, Json)!;
            var access = Enum.Parse<ConnectionAccess>(s.Access);
            if (access is ConnectionAccess.Sas or ConnectionAccess.AccountKey && string.IsNullOrEmpty(s.Secret)) throw new FormatException();
            if (s.V != 1 || string.IsNullOrEmpty(s.Account)) throw new FormatException();
            var c = new AzureConnection
            {
                Name = name, Account = s.Account, Container = string.IsNullOrEmpty(s.Container) ? null : s.Container, Tenant = s.Tenant,
                Access = access, Endpoint = new Uri(s.Url), secret = s.Secret,
                Expires = access == ConnectionAccess.Sas ? SasInfo.Parse(s.Secret!).Expires?.LocalDateTime : null,
            };
            c.Validate();
            return c;
        }
        catch (Exception e) when (e is JsonException or FormatException or ArgumentException or NullReferenceException or NotSupportedException)
        {
            throw new InvalidDataException($"The saved connection #{name} is damaged: remove it (Remove-AzureConnection) and add it again.");
        }
    }
}
