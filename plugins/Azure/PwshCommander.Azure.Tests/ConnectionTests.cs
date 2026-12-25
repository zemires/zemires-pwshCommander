// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Text;
using Microsoft.Extensions.Time.Testing;
using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Connections;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

sealed class MemoryVault : ICredentialVault
{
    public readonly Dictionary<string, byte[]> Entries = new(StringComparer.OrdinalIgnoreCase);
    public IReadOnlyList<(string Target, byte[] Secret)> Enumerate(string prefix) =>
        Entries.Where(e => e.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)).Select(e => (e.Key, e.Value)).ToList();
    public void Write(string target, string user, byte[] secret) => Entries[target] = secret;
    public bool Delete(string target) => Entries.Remove(target);
}

public class ConnectionParsingTests
{
    // Not a real key.
    static readonly string Key = Convert.ToBase64String(Encoding.UTF8.GetBytes("a key only for tests, no account"));
    const string Sig = "sig=c2VjcmV0%2Bsig%3D";
    const string AccountSas = "sv=2024-11-04&ss=b&srt=sco&sp=rwdl&se=2030-01-02T03:04:05Z&" + Sig;
    const string ContainerSas = "sv=2024-11-04&sr=c&sp=rl&se=2030-01-02&" + Sig;

    static AzureConnection Make(string input, string? container = null, string? tenant = null, bool signIn = false, bool anonymous = false) =>
        AzureConnection.Create("x", input, container, tenant, signIn, anonymous);

    static (ConnectionAccess, string, string?, string) Facts(AzureConnection c) => (c.Access, c.Account, c.Container, c.Endpoint.AbsoluteUri);

    [Fact]
    public void Urls()
    {
        const string root = "https://acct.blob.core.windows.net/";
        Assert.Equal((ConnectionAccess.Sas, "acct", null, root), Facts(Make(root + "?" + AccountSas)));
        Assert.Equal((ConnectionAccess.Sas, "acct", "c1", root), Facts(Make(root + "c1?restype=container&comp=list&" + ContainerSas)));
        Assert.Equal((ConnectionAccess.Anonymous, "acct", "c1", root), Facts(Make(root + "c1")));
        Assert.Equal((ConnectionAccess.SignIn, "acct", "c1", root), Facts(Make(root + "c1", signIn: true)));
        Assert.Equal((ConnectionAccess.SignIn, "acct", null, root), Facts(Make(root, tenant: "contoso.com")));
        Assert.Equal((ConnectionAccess.Anonymous, "me", "c", "http://127.0.0.1:10010/me"), Facts(Make("http://127.0.0.1:10010/me/c")));
        Assert.Equal(new DateTime(2030, 1, 2, 3, 4, 5, DateTimeKind.Utc).ToLocalTime(), Make(root + "?" + AccountSas).Expires);
    }

    [Fact]
    public void ConnectionStrings()
    {
        Assert.Equal((ConnectionAccess.AccountKey, "acct", null, "https://acct.blob.core.windows.net/"),
            Facts(Make($"DefaultEndpointsProtocol=https;AccountName=acct;AccountKey={Key};EndpointSuffix=core.windows.net")));
        Assert.Equal((ConnectionAccess.AccountKey, "acct", "only", "https://acct.blob.core.windows.net/"),
            Facts(Make($"AccountName=acct;AccountKey={Key};ContainerName=only")));
        Assert.Equal((ConnectionAccess.Sas, "acct", null, "https://acct.blob.core.windows.net/"),
            Facts(Make($"BlobEndpoint=https://acct.blob.core.windows.net/;QueueEndpoint=https://acct.queue.core.windows.net/;SharedAccessSignature={AccountSas}")));
        Assert.Equal((ConnectionAccess.AccountKey, "me", null, "http://127.0.0.1:10010/me"),
            Facts(Make($"DefaultEndpointsProtocol=http;AccountName=me;AccountKey={Key};BlobEndpoint=http://127.0.0.1:10010/me;")));
    }

    [Theory]
    [InlineData("UseDevelopmentStorage=true", "#emulator")]
    [InlineData("https://acct.blob.core.windows.net/?" + ContainerSas, "for one container")]
    [InlineData("https://acct.blob.core.windows.net/?sv=1&ss=b&srt=co&sp=rl&" + Sig, "srt with s")]
    [InlineData("https://acct.blob.core.windows.net/?sv=1&ss=f&srt=sco&sp=rl&" + Sig, "not for the Blob service")]
    [InlineData("https://acct.blob.core.windows.net/c?sv=1&sr=c&sp=r&" + Sig, "permission List")]
    [InlineData("https://acct.blob.core.windows.net/c?sv=1&sr=b&sp=r&" + Sig, "single blob")]
    [InlineData("https://acct.blob.core.windows.net/c/b.txt?sv=1&sr=b&sp=r&" + Sig, "names a blob")]
    [InlineData("https://acct.blob.core.windows.net/c?sv=secretvalue", "without a signature")]
    [InlineData("https://acct.dfs.core.windows.net/c", "Only the Blob service")]
    [InlineData("http://acct.blob.core.windows.net/c", "Only https")]
    [InlineData("https://evil.example/", "only used with Azure Storage")]
    [InlineData("https://acct.blob.core.windows.net.evil.example/", "only used with Azure Storage")]
    [InlineData("https://acct.blob.core.windows.net:8443/", "only used with Azure Storage")]
    [InlineData("AccountName=acct;AccountKey=secretvalue!", "not valid Base64")]
    [InlineData("AccountKey=secretvalue", "no AccountName")]
    [InlineData("secretvalue", "neither a URL")]
    [InlineData("", "No URL")]
    public void RefusesWithoutRepeatingTheInput(string input, string reason)
    {
        var e = Assert.Throws<ArgumentException>(() => Make(input));
        Assert.Contains(reason, e.Message);
        Assert.DoesNotContain("secretvalue", e.ToString());
        Assert.DoesNotContain("c2VjcmV0", e.ToString());
    }

    [Fact]
    public void AnonymousNeedsAContainerAndChoicesMustFit()
    {
        Assert.Throws<ArgumentException>(() => Make("https://acct.blob.core.windows.net/", anonymous: true));
        Assert.Throws<ArgumentException>(() => Make("https://acct.blob.core.windows.net/c", signIn: true, anonymous: true));
        Assert.Throws<ArgumentException>(() => Make("https://acct.blob.core.windows.net/c?" + ContainerSas, signIn: true));
        Assert.Throws<ArgumentException>(() => Make("https://acct.blob.core.windows.net/c", container: "other"));
    }

    [Fact]
    public void Names()
    {
        Assert.Equal("backup", AzureConnection.CheckName("#backup"));
        Assert.Equal("My data 2", AzureConnection.CheckName(@"Az:\#My data 2"));
        foreach (var bad in new[] { "", "#", "a\\b", "a/b", "a*b", "a:b", "..", "x.", "emulator", "Emulator-10010", "emulator-x", new string('a', 64) })
            Assert.Throws<ArgumentException>(() => AzureConnection.CheckName(bad));
    }

    [Fact]
    public void NoSecretInTextOrProperties()
    {
        foreach (var c in new[] { Make("https://acct.blob.core.windows.net/?" + AccountSas), Make($"AccountName=acct;AccountKey={Key}") })
        {
            var shown = c + string.Join("|", typeof(AzureConnection).GetProperties().Select(p => p.GetValue(c)));
            var account = c.ToAccount();
            shown += account + "|" + account.Credential;
            Assert.DoesNotContain("c2VjcmV0", shown);
            Assert.DoesNotContain(Key, shown);
        }
    }
}

public class AzureConnectionsTests
{
    static readonly string Key = Convert.ToBase64String(new byte[32]);

    static (AzureConnections All, MemoryVault Vault) New()
    {
        var vault = new MemoryVault();
        return (new AzureConnections(vault, AzureConnections.Prefix, null, new FakeTimeProvider(DateTimeOffset.UtcNow)), vault);
    }

    [Fact]
    public void RoundTrip()
    {
        var (all, vault) = New();
        all.Save(AzureConnection.Create("Backup", $"AccountName=acct;AccountKey={Key};ContainerName=c1"));
        all.Save(AzureConnection.Create("pub", "https://acct.blob.core.windows.net/c2"));
        Assert.Equal(new[] { "pwshCommander:azure:Backup", "pwshCommander:azure:pub" }, vault.Entries.Keys.Order());
        var c = Assert.Single(all.Get("#backup"));
        Assert.Equal(("Backup", "acct", "c1", ConnectionAccess.AccountKey), (c.Name, c.Account, c.Container, c.Access));
        Assert.IsType<SharedKeyCredential>(c.ToAccount().Credential);
        Assert.True(all.Remove(@"Az:\#BACKUP"));
        Assert.False(all.Remove("backup"));
        Assert.Equal(new[] { "pub" }, all.Get(null).Select(x => x.Name));
    }

    [Fact]
    public void DamagedEntryWarnsAndCanBeRemoved()
    {
        var (all, vault) = New();
        vault.Entries["pwshCommander:azure:bad"] = Encoding.UTF8.GetBytes("{\"secret\":\"hidden");
        // An entry changed by hand cannot send the Entra token elsewhere.
        vault.Entries["pwshCommander:azure:evil"] = Encoding.UTF8.GetBytes("{\"v\":1,\"url\":\"https://evil.example/\",\"account\":\"a\",\"access\":\"SignIn\"}");
        all.Save(AzureConnection.Create("good", "https://acct.blob.core.windows.net/c"));
        var warnings = new List<string>();
        Assert.Equal(new[] { "#good" }, all.Items(warnings.Add, default).Select(i => i.Name));
        Assert.Equal(2, warnings.Count);
        Assert.All(warnings, w => Assert.DoesNotContain("hidden", w));
        Assert.Contains("#bad", warnings[0]);
        Assert.Contains("#evil is damaged", Assert.Throws<AzureRequestException>(() => all.Account("#evil")).Message);
        Assert.True(all.Remove("bad"));
    }

    [Fact]
    public void TooLongIsRefused()
    {
        var (all, vault) = New();
        var c = AzureConnection.Create("long", "https://acct.blob.core.windows.net/c?sr=c&sp=l&sig=" + new string('a', 2600));
        Assert.Contains("too long", Assert.Throws<ArgumentException>(() => all.Save(c)).Message);
        Assert.Empty(vault.Entries);
    }

    [Fact]
    public void WindowsVault()
    {
        var vault = new WindowsCredentialVault();
        var prefix = $"pwshCommander-test:{Guid.NewGuid():N}:";
        try
        {
            Assert.Empty(vault.Enumerate(prefix));
            vault.Write(prefix + "a", "user", [1, 2, 3]);
            vault.Write(prefix + "a", "user", [4, 5]);
            var (target, secret) = Assert.Single(vault.Enumerate(prefix));
            Assert.Equal(prefix + "a", target);
            Assert.Equal(new byte[] { 4, 5 }, secret);
            vault.Write(prefix + "a", "user", new byte[WindowsCredentialVault.MaxSecret]);
            Assert.Throws<ArgumentException>(() => vault.Write(prefix + "a", "user", new byte[WindowsCredentialVault.MaxSecret + 1]));
        }
        finally { Assert.True(vault.Delete(prefix + "a")); }
        Assert.False(vault.Delete(prefix + "a"));
    }

    [Fact]
    public void Emulators()
    {
        Assert.Equal(new Emulator("#emulator", 10000), Emulator.Of("#Emulator", 10000));
        Assert.Equal(new Emulator("#emulator-10010", 10010), Emulator.Of("#emulator-10010", 10000));
        foreach (var bad in new[] { "#emulator-", "#emulator-0", "#emulator-65536", "#emulator-x", "#emulator--1", "#emulators" })
            Assert.Null(Emulator.Of(bad, 10000));
        Assert.Equal(new[] { "#emulator", "#emulator-10010", "#emulator-10020" },
            Emulator.Configured(10000, "10020, 10010;10000 x 10010").Select(e => e.Folder));
        Assert.Empty(Emulator.Configured(null, null));
    }

    [Fact]
    public void EndpointsEmulatorPort()
    {
        Assert.Equal(10000, Endpoints.From(new Dictionary<string, string?> { ["PWSHCMD_AZURE_TEST_EMULATOR_PORT"] = "5" }).EmulatorPort);
        var test = new Dictionary<string, string?> { ["PWSHCMD_AZURE_ARM_URL"] = "http://127.0.0.1:1/arm/" };
        Assert.Null(Endpoints.From(test).EmulatorPort);
        test["PWSHCMD_AZURE_TEST_EMULATOR_PORT"] = "5";
        Assert.Equal(5, Endpoints.From(test).EmulatorPort);
    }
}

public class StorageCredentialTests
{
    /// <summary>The example of Microsoft's page "Authorize with Shared Key" (Get Container Metadata).</summary>
    [Fact]
    public void DocumentedStringToSign()
    {
        var r = new HttpRequestMessage(HttpMethod.Get, "https://myaccount.blob.core.windows.net/mycontainer?restype=container&comp=metadata&timeout=20");
        r.Headers.TryAddWithoutValidation("x-ms-version", "2015-02-21");
        r.Headers.TryAddWithoutValidation("x-ms-date", "Fri, 26 Jun 2015 23:39:12 GMT");
        Assert.Equal("GET\n\n\n\n\n\n\n\n\n\n\n\nx-ms-date:Fri, 26 Jun 2015 23:39:12 GMT\nx-ms-version:2015-02-21\n/myaccount/mycontainer\ncomp:metadata\nrestype:container\ntimeout:20",
            SharedKeyCredential.StringToSign(r, "myaccount"));
    }

    [Fact]
    public void BodyRangeAndEmulatorPath()
    {
        var put = new HttpRequestMessage(HttpMethod.Put, "http://127.0.0.1:10000/devstoreaccount1/c/a%20b.txt?comp=block&blockid=AA%3D%3D") { Content = new ByteArrayContent([1, 2, 3]) };
        put.Content.Headers.ContentType = new("application/octet-stream");
        Assert.Equal("PUT\n\n\n3\n\napplication/octet-stream\n\n\n\n\n\n\n/devstoreaccount1/devstoreaccount1/c/a%20b.txt\nblockid:AA==\ncomp:block",
            SharedKeyCredential.StringToSign(put, "devstoreaccount1"));
        var get = new HttpRequestMessage(HttpMethod.Get, "https://a.blob.core.windows.net/c/b");
        get.Headers.Range = new(0, 9);
        Assert.Contains("\nbytes=0-9\n/a/c/b", SharedKeyCredential.StringToSign(get, "a"));
    }

    [Fact]
    public void SasIsAddedAsGivenAndErrorsNameTheConnection()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 25, 0, 0, 0, TimeSpan.Zero));
        const string sas = "sp=rl&se=2026-12-24T00%3A00%3A00Z&sig=a%2Bb%2F%3D";
        var (http, source, handler) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.Forbidden, "<Error><Code>AuthenticationFailed</Code><Message>no. sig=a+b</Message></Error>"));
        var e = Assert.Throws<AzureRequestException>(() => http.Send(() => new(HttpMethod.Get, "https://a.blob.core.windows.net/c?comp=list"), "", AzureHttp.StorageResource, default,
            credential: new SasCredential("#x", sas, clock)));
        Assert.EndsWith("?comp=list&" + sas, handler.Requests.Single().Url.AbsoluteUri);
        Assert.False(handler.Requests[0].Headers.ContainsKey("Authorization"));
        Assert.Equal(0, source.Calls);
        Assert.Contains("The SAS of #x expired on", e.Message);
        Assert.DoesNotContain("a+b", e.Message);
        Assert.DoesNotContain("Storage Blob Data Reader", e.Message);
    }

    [Fact]
    public void KeyIsNotRetriedAfter401()
    {
        var (http, source, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.Unauthorized));
        var e = Assert.Throws<AzureRequestException>(() => http.Send(() => new(HttpMethod.Get, "https://a.blob.core.windows.net/"), "", AzureHttp.StorageResource, default,
            credential: new SharedKeyCredential("#x", "a", Convert.ToBase64String(new byte[32]))));
        Assert.StartsWith("SharedKey a:", Assert.Single(handler.Requests).Headers["Authorization"]);
        Assert.Equal(0, source.Calls);
        Assert.Contains("account key of #x was refused", e.Message);
    }

    [Fact]
    public void EmulatorNotRunning()
    {
        var (http, _, _) = Fakes.Http((_, _) => throw new HttpRequestException("refused"));
        var acct = new Emulator("#emulator-10010", 10010).ToAccount();
        var e = Assert.Throws<AzureRequestException>(() => new BlobClient(http, false).ListContainers(acct, "").ToList());
        Assert.Equal("The storage emulator does not answer on 127.0.0.1:10010: start Azurite, then Ctrl+R.", e.Message);
    }

    [Fact]
    public void SanitizeMasksKeysAndSignatures()
    {
        Assert.Equal("x AccountKey=…;b SharedAccessSignature=…&sp=l sig=… end",
            AzureRequestException.Sanitize("x AccountKey=abc==;b SharedAccessSignature=sv&sp=l sig=q%2B end"));
    }
}

public class ConnectionDriveTests
{
    const string Sas = "sr=c&sp=rwdl&sig=c2VjcmV0";

    /// <summary>A drive with connections over one fake blob service: "host/path" → content.</summary>
    sealed class World : IDisposable
    {
        public readonly Dictionary<string, string> Blobs = new(StringComparer.Ordinal);
        public readonly AzureConnections Connections = new(new MemoryVault(), AzureConnections.Prefix, null, TimeProvider.System);
        public readonly FakeHandler Handler;
        public readonly AzureCatalog Catalog;
        public readonly AzureStore Store;
        public bool Hns;
        public HttpStatusCode? RefuseCopy;

        public World()
        {
            AzureConnections.Override.Value = Connections;
            var (http, _, handler) = Fakes.Http(Answer);
            Handler = handler;
            var blobs = new BlobClient(http, false);
            Catalog = new AzureCatalog(new ArmClient(http, new Uri("https://management.azure.com/"), false), blobs, TimeProvider.System);
            Store = new AzureStore(Catalog, blobs);
        }

        public void Dispose() => AzureConnections.Override.Value = null;

        public void Add(string name, string input, bool signIn = false) => Connections.Save(AzureConnection.Create(name, input, signIn: signIn));

        HttpResponseMessage Answer(HttpRequestMessage r, int n)
        {
            var url = r.RequestUri!;
            var q = System.Web.HttpUtility.ParseQueryString(url.Query);
            // A custom domain of the account "acct".
            var at = (url.Host == "files.contoso.com" ? "acct.blob.core.windows.net" : url.Host) + url.AbsolutePath;
            if (url.Host == "management.azure.com") return new HttpResponseMessage(HttpStatusCode.Forbidden);
            if (q["comp"] == "properties")
            {
                var props = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent([]) };
                props.Headers.Add("x-ms-is-hns-enabled", Hns ? "true" : "false");
                return props;
            }
            if (q["comp"] == "list")
            {
                var prefix = at + "/" + q["prefix"];
                var xml = string.Concat(Blobs.Where(b => b.Key.StartsWith(prefix, StringComparison.Ordinal)).Select(b =>
                    $"<Blob><Name>{b.Key[(at.Length + 1)..]}</Name><Properties><Content-Length>{b.Value.Length}</Content-Length></Properties></Blob>"));
                return FakeHandler.Text(HttpStatusCode.OK, $"<EnumerationResults><Blobs>{xml}</Blobs><NextMarker /></EnumerationResults>");
            }
            if (r.Method == HttpMethod.Put)
            {
                if (r.Headers.Contains("x-ms-copy-source") && RefuseCopy is { } refused) return new HttpResponseMessage(refused);
                Blobs[at] = r.Headers.TryGetValues("x-ms-copy-source", out var from) && new Uri(from.First()) is var f
                    ? Blobs[f.Host + f.AbsolutePath] : r.Content!.ReadAsStringAsync().Result;
                return new HttpResponseMessage(HttpStatusCode.Created) { Content = new ByteArrayContent([]) };
            }
            if (!Blobs.TryGetValue(at, out var data)) return new HttpResponseMessage(HttpStatusCode.NotFound);
            if (r.Method == HttpMethod.Delete) { Blobs.Remove(at); return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new ByteArrayContent([]) }; }
            var found = new HttpResponseMessage(r.Method == HttpMethod.Get ? HttpStatusCode.PartialContent : HttpStatusCode.OK) { Content = new StringContent(data) };
            found.Headers.ETag = new($"\"{Convert.ToHexString(Encoding.UTF8.GetBytes(at))}\"");
            return found;
        }
    }

    [Fact]
    public void Paths()
    {
        using var w = new World();
        w.Add("one", "https://acct.blob.core.windows.net/c1");
        var free = AzurePath.Parse(@"#emulator-10010\c\d\f.txt");
        Assert.Equal((AzureLevel.Blob, "c", "d/f.txt", false), (free.Level, free.Container, free.BlobPath, free.Scoped));
        Assert.Equal(@"#emulator-10010\c\d\f.txt", free.ToProviderPath());
        Assert.Equal(@"#emulator-10010\c", free.Parent.Parent.ToProviderPath());
        Assert.Equal(AzureLevel.Account, free.Parent.Parent.Parent.Level);
        Assert.True(free.Parent.Parent.Parent.IsConnectionRoot);
        Assert.Equal(AzureLevel.Root, free.Parent.Parent.Parent.Parent.Level);

        var scoped = AzurePath.Parse(@"#one\d\f.txt");
        Assert.Equal((AzureLevel.Blob, "c1", "d/f.txt", true), (scoped.Level, scoped.Container, scoped.BlobPath, scoped.Scoped));
        Assert.Equal(@"#one\d\f.txt", scoped.ToProviderPath());
        Assert.Equal((AzureLevel.Container, true), (scoped.Parent.Parent.Level, scoped.Parent.Parent.IsConnectionRoot));
        Assert.Equal(AzureLevel.Root, scoped.Parent.Parent.Parent.Level);
        Assert.Equal(scoped, AzurePath.Parse("").Child("#one").Child("d").Child("f.txt"));
    }

    [Fact]
    public void RootWithoutSignInShowsConnectionsAndWarns()
    {
        using var w = new World();
        // Without connections the failure is the answer.
        Assert.Throws<AzureRequestException>(() => w.Catalog.List(AzurePath.Parse(""), default));
        w.Add("one", "https://acct.blob.core.windows.net/c1");
        var warnings = new List<string>();
        Assert.Equal(new[] { "#one" }, w.Catalog.List(AzurePath.Parse(""), default, warnings.Add).Select(i => i.Name));
        Assert.StartsWith("Tenants are not shown.", Assert.Single(warnings));
        // A tenant's path still says why it is not there.
        Assert.Throws<AzureRequestException>(() => w.Catalog.Find(AzurePath.Parse("contoso.com"), default));
        Assert.Null(w.Catalog.Find(AzurePath.Parse("#nope"), default));
    }

    [Fact]
    public void AConnectionIsFoundWithoutARequest()
    {
        using var w = new World();
        w.Add("one", "https://acct.blob.core.windows.net/c1");
        Assert.Equal("Connection", w.Catalog.Find(AzurePath.Parse("#one"), default)!.Kind);
        Assert.Equal("Emulator", w.Catalog.Find(AzurePath.Parse("#emulator-10010"), default)!.Kind);
        Assert.Empty(w.Handler.Requests);
    }

    [Fact]
    public void DeletingTheFolderOfAConnectionNeverDeletesItsContainer()
    {
        using var w = new World();
        w.Add("one", "https://acct.blob.core.windows.net/c1?" + Sas);
        w.Blobs["acct.blob.core.windows.net/c1/f"] = "x";
        Assert.Throws<NotSupportedException>(() => w.Store.Delete("#one", true, default));
        Assert.Throws<NotSupportedException>(() => w.Store.Delete("#one", false, default));
        Assert.Empty(w.Handler.Requests);
    }

    [Fact]
    public void SameBlobThroughTwoConnectionsIsRefused()
    {
        using var w = new World();
        w.Add("a", "https://acct.blob.core.windows.net/c1?" + Sas);
        w.Add("b", "https://ACCT.blob.core.windows.net/?ss=b&srt=sco&sp=rwdl&sig=eA");
        w.Blobs["acct.blob.core.windows.net/c1/f"] = "x";
        Assert.Contains("same blob", Assert.Throws<IOException>(() => w.Store.TryCopyWithin(@"#a\f", @"#b\c1\f", default)).Message);
        Assert.Throws<IOException>(() => w.Store.TryCopyWithin(@"#emulator\c\f", @"#emulator-10000\c\f", default));
        Assert.Empty(w.Handler.Requests);
    }

    [Fact]
    public void SameBlobThroughACustomDomainIsRefused()
    {
        using var w = new World();
        w.Add("a", "https://acct.blob.core.windows.net/c1?" + Sas);
        w.Add("b", "https://files.contoso.com/c1?" + Sas);
        w.Add("c", "https://other.blob.core.windows.net/c1?" + Sas);
        w.Blobs["acct.blob.core.windows.net/c1/f"] = "x";
        w.Blobs["other.blob.core.windows.net/c1/f"] = "x";
        Assert.Contains("same blob", Assert.Throws<IOException>(() => w.Store.TryCopyWithin(@"#a\f", @"#b\f", default)).Message);
        Assert.Contains("same blob", Assert.Throws<IOException>(() => w.Store.TryCopyWithin(@"#b\f", @"#a\f", default)).Message);
        // The same name in another account is another blob.
        Assert.True(w.Store.TryCopyWithin(@"#c\f", @"#a\f", default));
    }

    [Fact]
    public void CopiesByTheServiceOnlyWhenItMayReadTheSource()
    {
        using var w = new World();
        var key = Convert.ToBase64String(new byte[32]);
        w.Add("sas", "https://acct.blob.core.windows.net/c1?" + Sas);
        w.Add("pub", "https://public.blob.core.windows.net/c1");
        w.Add("key", $"AccountName=keyed;AccountKey={key};ContainerName=c1");
        w.Add("entra", "https://entra.blob.core.windows.net/c1", signIn: true);
        w.Add("custom", "https://files.example.com/c1?" + Sas);
        foreach (var host in new[] { "acct", "public", "keyed", "entra" }) w.Blobs[$"{host}.blob.core.windows.net/c1/f"] = host;
        w.Blobs["files.example.com/c1/f"] = "custom";

        FakeHandler.Seen Copy(string from, string to)
        {
            Assert.True(w.Store.TryCopyWithin($@"#{from}\f", $@"#{to}\{from}", default));
            return w.Handler.Requests.Last();
        }
        var bySas = Copy("sas", "key");
        Assert.Equal("https://acct.blob.core.windows.net/c1/f?" + Sas, bySas.Headers["x-ms-copy-source"]);
        Assert.False(bySas.Headers.ContainsKey("x-ms-copy-source-authorization"));
        Assert.StartsWith("SharedKey keyed:", bySas.Headers["Authorization"]);
        Assert.Equal("https://public.blob.core.windows.net/c1/f", Copy("pub", "sas").Headers["x-ms-copy-source"]);
        Assert.StartsWith("Bearer ", Copy("entra", "sas").Headers["x-ms-copy-source-authorization"]);

        // A key cannot be lent; a SAS or token goes to no other host.
        Assert.False(w.Store.TryCopyWithin(@"#key\f", @"#sas\x", default));
        Assert.False(w.Store.TryCopyWithin(@"#sas\f", @"#custom\x", default));
        Assert.False(w.Store.TryCopyWithin(@"#entra\f", @"#custom\x", default));
        Assert.DoesNotContain(w.Handler.Requests, r => r.Url.Host == "files.example.com" && r.Headers.ContainsKey("x-ms-copy-source"));

        // Refused by the service: the caller streams.
        w.RefuseCopy = HttpStatusCode.Forbidden;
        Assert.False(w.Store.TryCopyWithin(@"#sas\f", @"#key\y", default));
    }

    [Fact]
    public void NewFolderAsksTheServiceForTheNamespaceOnce()
    {
        using var w = new World { Hns = true };
        w.Add("one", "https://acct.blob.core.windows.net/c1?" + Sas);
        w.Store.NewFolder(@"#one\d", true, default);
        w.Store.NewFolder(@"#one\e", true, default);
        Assert.Equal("true", w.Handler.Requests.Last(r => r.Method == HttpMethod.Put).Headers["x-ms-meta-hdi_isfolder"]);
        Assert.Single(w.Handler.Requests, r => r.Url.Query.Contains("comp=properties"));
    }

    [Fact]
    public void UrlHasNoSas()
    {
        using var w = new World();
        w.Add("one", "https://acct.blob.core.windows.net/c1?" + Sas);
        w.Blobs["acct.blob.core.windows.net/c1/f"] = "x";
        Assert.Equal("https://acct.blob.core.windows.net/c1/f", Assert.Single(w.Catalog.List(AzurePath.Parse("#one"), default)).Url);
    }
}
