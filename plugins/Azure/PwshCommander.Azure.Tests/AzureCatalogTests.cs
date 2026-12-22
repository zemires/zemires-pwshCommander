// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Text;
using Microsoft.Extensions.Time.Testing;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class AzureCatalogTests
{
    const string Tenants = "{\"value\":[{\"tenantId\":\"t1\",\"defaultDomain\":\"contoso.com\",\"displayName\":\"Contoso\"}]}";
    const string Subs = "{\"value\":[{\"subscriptionId\":\"s1\",\"displayName\":\"Sub A\",\"state\":\"Enabled\",\"tenantId\":\"t1\"}]}";
    const string Accounts = "{\"value\":[{\"id\":\"/subscriptions/s1/x/acct\",\"name\":\"acct\",\"location\":\"westeurope\",\"kind\":\"StorageV2\"," +
        "\"sku\":{\"name\":\"Standard_LRS\"},\"properties\":{\"primaryEndpoints\":{\"blob\":\"https://acct.blob.core.windows.net/\"}}}]}";

    static readonly AzurePath C1 = AzurePath.Parse(@"contoso.com\Sub A\acct\c1");

    /// <summary>A fake Az: ARM answers above, the blob listing from <paramref name="blobs"/> (the request's
    /// prefix → the XML of its Blobs element).</summary>
    sealed class World
    {
        public readonly FakeTimeProvider Clock = new(new DateTimeOffset(2026, 12, 15, 12, 0, 0, TimeSpan.Zero));
        public readonly FakeHandler Handler;
        public readonly AzureCatalog Catalog;
        public Func<string, string> Blobs = _ => "";
        public string SubsJson = Subs;

        public World()
        {
            var (http, _, handler) = Fakes.Http((req, _) => Answer(req));
            Handler = handler;
            Catalog = new AzureCatalog(new ArmClient(http, new Uri("https://management.azure.com/"), false), new BlobClient(http, false), Clock);
        }

        HttpResponseMessage Answer(HttpRequestMessage req)
        {
            var url = req.RequestUri!;
            if (url.Host == "management.azure.com")
            {
                var path = url.AbsolutePath;
                var json = path == "/tenants" ? Tenants : path == "/subscriptions" ? SubsJson : path.EndsWith("/storageAccounts") ? Accounts : "{\"value\":[]}";
                return FakeHandler.Text(HttpStatusCode.OK, json, "application/json");
            }
            var query = System.Web.HttpUtility.ParseQueryString(url.Query);
            if (query["comp"] == "list" && query["restype"] == "container")
                return FakeHandler.Text(HttpStatusCode.OK, $"<EnumerationResults><Blobs>{Blobs(query["prefix"] ?? "")}</Blobs><NextMarker /></EnumerationResults>");
            if (query["comp"] == "list")
                return FakeHandler.Text(HttpStatusCode.OK, "<EnumerationResults><Containers><Container><Name>c1</Name><Properties /></Container></Containers><NextMarker /></EnumerationResults>");
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        }

        public int Count => Handler.Requests.Count;
    }

    static string Blob(string name, long length = 3, bool folder = false) =>
        $"<Blob><Name>{name}</Name><Properties><Last-Modified>Tue, 15 Dec 2026 10:00:00 GMT</Last-Modified><Content-Length>{length}</Content-Length><BlobType>BlockBlob</BlobType></Properties>" +
        (folder ? "<Metadata><hdi_isfolder>true</hdi_isfolder></Metadata>" : "<Metadata />") + "</Blob>";

    static string Prefix(string name) => $"<BlobPrefix><Name>{name}</Name></BlobPrefix>";

    [Fact]
    public void ListsEveryLevel()
    {
        var w = new World { Blobs = p => p == "" ? Prefix("dir/") + Blob("f.txt", 5) : "" };
        Assert.Equal(new[] { "contoso.com" }, w.Catalog.List(AzurePath.Parse(""), default).Select(i => i.Name));
        Assert.Equal(new[] { "Sub A" }, w.Catalog.List(AzurePath.Parse("contoso.com"), default).Select(i => i.Name));
        var acct = w.Catalog.List(AzurePath.Parse(@"contoso.com\Sub A"), default).Single();
        Assert.Equal(("acct", "StorageAccount", "westeurope"), (acct.Name, acct.Kind, acct.Location));
        Assert.Equal(new[] { "c1" }, w.Catalog.List(AzurePath.Parse(@"contoso.com\Sub A\acct"), default).Select(i => i.Name));
        var items = w.Catalog.List(C1, default);
        Assert.Equal(new[] { ("dir", true), ("f.txt", false) }, items.Select(i => (i.Name, i.PSIsContainer)));
        var f = items[1];
        Assert.Equal(5, f.Length);
        Assert.Equal(new DateTime(2026, 12, 15, 10, 0, 0, DateTimeKind.Utc).ToLocalTime(), f.LastWriteTime);
        Assert.Equal("https://acct.blob.core.windows.net/c1/f.txt", f.Url);
    }

    [Fact]
    public void TenantsAndSubscriptionsAlsoResolveById()
    {
        var w = new World { Blobs = p => p == "" ? Blob("f.txt", 5) : "" };
        Assert.Equal("contoso.com", w.Catalog.Find(AzurePath.Parse("T1"), default)?.Name);
        Assert.Equal("Sub A", w.Catalog.Find(AzurePath.Parse(@"t1\S1"), default)?.Name);
        Assert.Equal("Sub A", w.Catalog.Find(AzurePath.Parse(@"contoso.com\s1"), default)?.Name);
        Assert.Equal(new[] { "acct" }, w.Catalog.List(AzurePath.Parse(@"t1\s1"), default).Select(i => i.Name));
        Assert.Equal(new[] { "f.txt" }, w.Catalog.List(AzurePath.Parse(@"t1\s1\acct\c1"), default).Select(i => i.Name));
        var (tenant, sub, acct) = w.Catalog.Resolve(AzurePath.Parse(@"t1\s1\acct\c1"), default);
        Assert.Equal(("t1", "s1", "acct"), (tenant.Id, sub.Id, acct.Name));
        Assert.Null(w.Catalog.Find(AzurePath.Parse(@"t1\s2"), default));
    }

    [Fact]
    public void DuplicateSubscriptionNamesGetIdPrefix()
    {
        var w = new World
        {
            SubsJson = "{\"value\":[{\"subscriptionId\":\"aaaaaaaa-1111\",\"displayName\":\"Dev\"},{\"subscriptionId\":\"bbbbbbbb-2222\",\"displayName\":\"dev\"}," +
                       "{\"subscriptionId\":\"cccccccc-3333\",\"displayName\":\"Prod\"},{\"subscriptionId\":\"dddddddd-4444\",\"displayName\":\"A/B\"}]}",
        };
        var names = w.Catalog.List(AzurePath.Parse("contoso.com"), default).Select(i => i.Name).ToList();
        Assert.Equal(new[] { "Dev (aaaaaaaa)", "dev (bbbbbbbb)", "Prod", "A_B (dddddddd)" }, names);
        // The folder name resolves back to its subscription.
        var (_, sub) = w.Catalog.ResolveSubscription(AzurePath.Parse(@"contoso.com\dev (bbbbbbbb)"), default);
        Assert.Equal("bbbbbbbb-2222", sub.Id);
    }

    [Fact]
    public void ASubscriptionWithoutANameIsNamedByItsId()
    {
        var subs = new[]
        {
            new SubscriptionInfo("eeeeeeee-5555", null!, "Enabled", "t1"),
            new SubscriptionInfo("ffffffff-6666", null!, "Enabled", "t1"),
            new SubscriptionInfo("aaaaaaaa-1111", "Dev", "Enabled", "t1"),
        };
        Assert.Equal(new[] { "eeeeeeee-5555", "ffffffff-6666", "Dev" }, AzureCatalog.Folders(subs).Select(f => f.Folder));
    }

    [Fact]
    public void SubscriptionWithSeparatorsInItsNameCanBeEntered()
    {
        var w = new World { SubsJson = "{\"value\":[{\"subscriptionId\":\"dddddddd-4444\",\"displayName\":\"A/B\\\\C:D\"}]}" };
        var folder = w.Catalog.List(AzurePath.Parse("contoso.com"), default).Single().Name;
        Assert.Equal("A_B_C_D (dddddddd)", folder);
        var (_, sub) = w.Catalog.ResolveSubscription(AzurePath.Parse(@"contoso.com\" + folder), default);
        Assert.Equal("dddddddd-4444", sub.Id);
        Assert.Equal(new[] { "acct" }, w.Catalog.List(AzurePath.Parse(@"contoso.com\" + folder), default).Select(i => i.Name));
    }

    [Fact]
    public void FindUsesFreshParentListing()
    {
        var w = new World { Blobs = p => p == "" ? Blob("f.txt") : "" };
        w.Catalog.List(C1, default);
        var before = w.Count;
        Assert.False(w.Catalog.Find(C1.Child("f.txt"), default)!.PSIsContainer);
        w.Clock.Advance(TimeSpan.FromSeconds(4));
        Assert.NotNull(w.Catalog.Find(C1.Child("f.txt"), default));
        Assert.Null(w.Catalog.Find(C1.Child("nope"), default));
        Assert.Equal(before, w.Count);
    }

    [Fact]
    public void FindAfter5SecondsAsksAgain()
    {
        var w = new World { Blobs = p => p == "" ? Blob("f.txt") : "" };
        w.Catalog.List(C1, default);
        var before = w.Count;
        w.Clock.Advance(TimeSpan.FromSeconds(6));
        w.Catalog.Find(C1.Child("f.txt"), default);
        Assert.True(w.Count > before);
    }

    [Fact]
    public void ForgetDropsTheParentListing()
    {
        var w = new World { Blobs = p => p == "" ? Blob("f.txt") : "" };
        w.Catalog.List(C1, default);
        var before = w.Count;
        w.Catalog.Forget(C1);
        w.Catalog.Find(C1.Child("f.txt"), default);
        Assert.True(w.Count > before);
    }

    [Fact]
    public void FindWithoutListingFindsBlobAndFolder()
    {
        var w = new World { Blobs = p => p == "d/" ? Blob("d/x") : "" };
        var d = w.Catalog.Find(C1.Child("d"), default);
        Assert.True(d!.PSIsContainer);
        Assert.Equal("Folder", d.Kind);
        Assert.Null(w.Catalog.Find(C1.Child("gone"), default));
        Assert.True(w.Catalog.Find(C1, default)!.PSIsContainer);
    }

    [Fact]
    public void VirtualFolderMergedUntilBlobExists()
    {
        var w = new World();
        w.Catalog.AddVirtualFolder(C1.Child("v").Child("w"));
        Assert.Equal(new[] { ("v", true) }, w.Catalog.List(C1, default).Select(i => (i.Name, i.PSIsContainer)));
        Assert.Equal(new[] { "w" }, w.Catalog.List(C1.Child("v"), default).Select(i => i.Name));
        Assert.True(w.Catalog.Find(C1.Child("v").Child("w"), default)!.PSIsContainer);

        // A blob lands in it: the folder is real now, and stays only as long as the blob does.
        w.Blobs = p => p == "" ? Prefix("v/") : p == "v/" ? Prefix("v/w/") : p == "v/w/" ? Blob("v/w/b") : "";
        Assert.Equal(new[] { "v" }, w.Catalog.List(C1, default).Select(i => i.Name));
        Assert.Equal(new[] { "w" }, w.Catalog.List(C1.Child("v"), default).Select(i => i.Name));
        Assert.Equal(new[] { "b" }, w.Catalog.List(C1.Child("v").Child("w"), default).Select(i => i.Name));
        w.Blobs = _ => "";
        Assert.Empty(w.Catalog.List(C1, default));
    }

    [Fact]
    public void HnsDirectoryMarkerIsAFolder()
    {
        var w = new World { Blobs = p => p == "" ? Prefix("d/") + Blob("d", 0, folder: true) + Blob("empty", 0, folder: true) : "" };
        var items = w.Catalog.List(C1, default);
        Assert.Equal(new[] { ("d", true), ("empty", true) }, items.Select(i => (i.Name, i.PSIsContainer)));
        Assert.All(items, i => Assert.Null(i.Length));
    }

    [Fact]
    public void BlobAndFolderOfTheSameNameAreBothListed()
    {
        var w = new World { Blobs = p => p == "" ? Blob("a") + Prefix("a/") : "" };
        var items = w.Catalog.List(C1, default);
        Assert.Equal(new[] { ("a", true), ("a", false) }, items.Select(i => (i.Name, i.PSIsContainer)));
        // A path names the folder (so cd works).
        Assert.True(w.Catalog.Find(C1.Child("a"), default)!.PSIsContainer);
    }

    [Fact]
    public void NamesAPathCannotAddressAreSkipped()
    {
        var w = new World { Blobs = p => p == "" ? Prefix("./") + Prefix("x\\y/") + Blob("..") + Blob("ok") + Prefix("/") : "" };
        var warnings = new List<string>();
        var items = w.Catalog.List(C1, default, warnings.Add);
        Assert.Equal(new[] { "ok" }, items.Select(i => i.Name));
        Assert.Single(warnings);
        Assert.Contains("4", warnings[0]);
    }
}
