// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Security;
using System.Text;
using System.Xml.Linq;
using Microsoft.Extensions.Time.Testing;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class AzureStoreTests
{
    const string Flat = @"contoso.com\Sub A\acct\c1";
    const string Hns = @"contoso.com\Sub A\hns\c1";
    const int MiB = 1 << 20;

    /// <summary>A small stateful fake of ARM and the Blob service (accounts <c>acct</c>, flat, and <c>hns</c>):
    /// blobs, staged blocks, ranges, copies, deletes. <see cref="Hook"/> may answer a request first.</summary>
    sealed class World
    {
        const string Tenants = "{\"value\":[{\"tenantId\":\"t1\",\"defaultDomain\":\"contoso.com\",\"displayName\":\"Contoso\"}]}";
        const string Subs = "{\"value\":[{\"subscriptionId\":\"s1\",\"displayName\":\"Sub A\",\"state\":\"Enabled\",\"tenantId\":\"t1\"}]}";

        static string Account(string name, bool hns) =>
            $"{{\"id\":\"/subscriptions/s1/x/{name}\",\"name\":\"{name}\",\"location\":\"westeurope\",\"kind\":\"StorageV2\",\"sku\":{{\"name\":\"Standard_LRS\"}}," +
            $"\"properties\":{{\"isHnsEnabled\":{(hns ? "true" : "false")},\"primaryEndpoints\":{{\"blob\":\"https://{name}.blob.core.windows.net/\"}}}}}}";

        /// <summary><paramref name="Size"/>: the length Azure reports, when the test does not hold that many bytes.</summary>
        public sealed record Blob(byte[] Data, Dictionary<string, string> Meta, long? Size = null)
        {
            public long Length => Size ?? Data.Length;
        }

        /// <summary>"account/container/blob" → blob.</summary>
        public readonly Dictionary<string, Blob> Blobs = new(StringComparer.Ordinal);
        readonly Dictionary<string, Dictionary<string, byte[]>> staged = new(StringComparer.Ordinal);
        public readonly FakeHandler Handler;
        public readonly AzureStore Store;
        public Func<HttpRequestMessage, int, HttpResponseMessage?>? Hook;

        public World()
        {
            var (http, _, handler) = Fakes.Http(Answer);
            Handler = handler;
            var blobs = new BlobClient(http, false);
            var catalog = new AzureCatalog(new ArmClient(http, new Uri("https://management.azure.com/"), false), blobs, new FakeTimeProvider(DateTimeOffset.UtcNow));
            Store = new AzureStore(catalog, blobs);
        }

        public void Put(string account, string blob, string data, bool folder = false) =>
            Blobs[$"{account}/c1/{blob}"] = new Blob(Encoding.UTF8.GetBytes(data), folder ? new() { ["hdi_isfolder"] = "true" } : new());

        public string Text(string account, string blob) => Encoding.UTF8.GetString(Blobs[$"{account}/c1/{blob}"].Data);

        /// <summary>The Blob service requests (not ARM).</summary>
        public List<FakeHandler.Seen> BlobRequests => Handler.Requests.Where(r => r.Url.Host != "management.azure.com").ToList();

        HttpResponseMessage Answer(HttpRequestMessage req, int n)
        {
            if (Hook?.Invoke(req, n) is { } hooked) return hooked;
            var url = req.RequestUri!;
            if (url.Host == "management.azure.com")
            {
                var path = url.AbsolutePath;
                var json = path == "/tenants" ? Tenants : path == "/subscriptions" ? Subs
                    : path.EndsWith("/storageAccounts") ? $"{{\"value\":[{Account("acct", false)},{Account("hns", true)}]}}" : "{\"value\":[]}";
                return FakeHandler.Text(HttpStatusCode.OK, json, "application/json");
            }
            var account = url.Host.Split('.')[0];
            var segs = url.AbsolutePath.TrimStart('/').Split('/').Select(Uri.UnescapeDataString).ToArray();
            var container = segs[0];
            var blob = string.Join('/', segs.Skip(1));
            var key = $"{account}/{container}/{blob}";
            var q = System.Web.HttpUtility.ParseQueryString(url.Query);
            var body = req.Content == null ? [] : req.Content.ReadAsByteArrayAsync().Result;

            if (q["restype"] == "container" && q["comp"] == "list") return List(account, container, q["prefix"] ?? "", q["delimiter"]);
            if (q["restype"] == "container") return new HttpResponseMessage(HttpStatusCode.Created);
            if (req.Method == HttpMethod.Put && q["comp"] == "block")
            {
                if (!staged.TryGetValue(key, out var s)) staged[key] = s = new();
                s[q["blockid"]!] = body;
                return new HttpResponseMessage(HttpStatusCode.Created);
            }
            if (req.Method == HttpMethod.Put && q["comp"] == "blocklist")
            {
                var ids = XDocument.Parse(Encoding.UTF8.GetString(body)).Root!.Elements("Latest").Select(e => e.Value).ToList();
                var s = staged[key];
                Blobs[key] = new Blob(ids.SelectMany(id => s[id]).ToArray(), new());
                staged.Remove(key);
                return new HttpResponseMessage(HttpStatusCode.Created);
            }
            if (req.Method == HttpMethod.Put)
            {
                var meta = req.Headers.Where(h => h.Key.StartsWith("x-ms-meta-", StringComparison.OrdinalIgnoreCase))
                    .ToDictionary(h => h.Key["x-ms-meta-".Length..], h => h.Value.First());
                if (req.Headers.TryGetValues("x-ms-copy-source", out var src))
                {
                    var su = new Uri(src.First());
                    var ss = su.AbsolutePath.TrimStart('/').Split('/').Select(Uri.UnescapeDataString).ToArray();
                    body = Blobs[$"{su.Host.Split('.')[0]}/{ss[0]}/{string.Join('/', ss.Skip(1))}"].Data;
                }
                Blobs[key] = new Blob(body, meta);
                return new HttpResponseMessage(HttpStatusCode.Created);
            }
            if (!Blobs.TryGetValue(key, out var b)) return new HttpResponseMessage(HttpStatusCode.NotFound);
            if (req.Method == HttpMethod.Delete)
            {
                Blobs.Remove(key);
                return new HttpResponseMessage(HttpStatusCode.Accepted);
            }
            if (req.Method == HttpMethod.Head)
            {
                var r = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent([]) };
                r.Content.Headers.ContentLength = b.Length;
                foreach (var (k, v) in b.Meta) r.Headers.TryAddWithoutValidation("x-ms-meta-" + k, v);
                return r;
            }
            var range = req.Headers.Range?.Ranges.First();
            var from = (int)(range?.From ?? 0);
            var to = (int)Math.Min(range?.To ?? b.Data.Length - 1, b.Data.Length - 1);
            return new HttpResponseMessage(range == null ? HttpStatusCode.OK : HttpStatusCode.PartialContent)
            {
                Content = new ByteArrayContent(b.Data[from..(to + 1)]),
            };
        }

        HttpResponseMessage List(string account, string container, string prefix, string? delimiter)
        {
            var sb = new StringBuilder();
            var prefixes = new HashSet<string>();
            foreach (var (key, b) in Blobs.OrderBy(k => k.Key, StringComparer.Ordinal))
            {
                var head = $"{account}/{container}/";
                if (!key.StartsWith(head + prefix, StringComparison.Ordinal)) continue;
                var name = key[head.Length..];
                var rest = name[prefix.Length..];
                var at = string.IsNullOrEmpty(delimiter) ? -1 : rest.IndexOf(delimiter, StringComparison.Ordinal);
                if (at >= 0)
                {
                    var p = prefix + rest[..(at + 1)];
                    if (prefixes.Add(p)) sb.Append($"<BlobPrefix><Name>{SecurityElement.Escape(p)}</Name></BlobPrefix>");
                    continue;
                }
                sb.Append($"<Blob><Name>{SecurityElement.Escape(name)}</Name><Properties><Content-Length>{b.Length}</Content-Length><BlobType>BlockBlob</BlobType></Properties>")
                  .Append("<Metadata>").Append(string.Concat(b.Meta.Select(m => $"<{m.Key}>{m.Value}</{m.Key}>"))).Append("</Metadata></Blob>");
            }
            return FakeHandler.Text(HttpStatusCode.OK, $"<EnumerationResults><Blobs>{sb}</Blobs><NextMarker /></EnumerationResults>");
        }
    }

    static byte[] Bytes(int length)
    {
        var b = new byte[length];
        for (var i = 0; i < length; i++) b[i] = (byte)('a' + i % 26);
        return b;
    }

    static string Query(FakeHandler.Seen r, string key) => System.Web.HttpUtility.ParseQueryString(r.Url.Query)[key] ?? "";

    [Fact]
    public void SmallFileIsOnePutBlob()
    {
        var w = new World();
        var progress = new List<long>();
        w.Store.Write($@"{Flat}\d\small.txt", new MemoryStream(Bytes(100)), 100, null, progress.Add, default);
        var puts = w.BlobRequests.Where(r => r.Method == HttpMethod.Put).ToList();
        Assert.Single(puts);
        Assert.Equal("", puts[0].Url.Query);
        Assert.Equal("text/plain", puts[0].Headers["x-ms-blob-content-type"]);
        Assert.Equal(100, w.Blobs["acct/c1/d/small.txt"].Data.Length);
        Assert.Equal(100, progress.Last());
    }

    [Fact]
    public void LargeFileIsBlocksThenList()
    {
        var w = new World();
        var data = Bytes(20 * MiB);
        var progress = new List<long>();
        w.Store.Write($@"{Flat}\big.bin", new MemoryStream(data), data.Length, null, progress.Add, default);
        var puts = w.BlobRequests.Where(r => r.Method == HttpMethod.Put).ToList();
        Assert.Equal(new[] { "block", "block", "block", "blocklist" }, puts.Select(r => Query(r, "comp")));
        var ids = puts.Take(3).Select(r => Query(r, "blockid")).ToList();
        Assert.Single(ids.Select(i => i.Length).Distinct());
        Assert.Equal(3, ids.Distinct().Count());
        Assert.Equal(data, w.Blobs["acct/c1/big.bin"].Data);
        Assert.Equal(data.Length, progress.Last());
    }

    [Fact]
    public void StoppedUploadKeepsTheExistingBlob()
    {
        var w = new World();
        w.Put("acct", "big.bin", "old");
        using var cts = new CancellationTokenSource();
        var blocks = 0;
        w.Hook = (req, _) =>
        {
            if (req.RequestUri!.Query.Contains("comp=block&") && ++blocks == 2) cts.Cancel();
            return null;
        };
        var data = Bytes(20 * MiB);
        Assert.ThrowsAny<OperationCanceledException>(() => w.Store.Write($@"{Flat}\big.bin", new MemoryStream(data), data.Length, null, _ => { }, cts.Token));
        Assert.DoesNotContain(w.BlobRequests, r => Query(r, "comp") == "blocklist");
        Assert.Equal("old", w.Text("acct", "big.bin"));
    }

    [Fact]
    public void UploadSurvivesA401BetweenBlocks()
    {
        var w = new World();
        var blocks = 0;
        w.Hook = (req, _) => req.RequestUri!.Query.Contains("comp=block&") && ++blocks == 2 ? new HttpResponseMessage(HttpStatusCode.Unauthorized) : null;
        var data = Bytes(20 * MiB);
        w.Store.Write($@"{Flat}\big.bin", new MemoryStream(data), data.Length, null, _ => { }, default);
        Assert.Equal(4, w.BlobRequests.Count(r => Query(r, "comp") == "block"));
        Assert.Single(w.BlobRequests, r => Query(r, "comp") == "blocklist");
        Assert.Equal(data, w.Blobs["acct/c1/big.bin"].Data);
    }

    [Fact]
    public void ReadStreamsRanges()
    {
        var w = new World();
        var data = Bytes(20 * MiB);
        w.Blobs["acct/c1/big.bin"] = new World.Blob(data, new());
        using var s = w.Store.OpenRead($@"{Flat}\big.bin", default);
        var copy = new MemoryStream();
        s.CopyTo(copy);
        Assert.Equal(data, copy.ToArray());
        var ranges = w.BlobRequests.Where(r => r.Method == HttpMethod.Get && r.Headers.ContainsKey("Range")).Select(r => r.Headers["Range"]).ToList();
        Assert.Equal(new[] { $"bytes=0-{8 * MiB - 1}", $"bytes={8 * MiB}-{16 * MiB - 1}", $"bytes={16 * MiB}-{20 * MiB - 1}" }, ranges);
    }

    [Fact]
    public void ReadRetriesADroppedRangeOnce()
    {
        var w = new World();
        var data = Bytes(1000);
        w.Blobs["acct/c1/f.bin"] = new World.Blob(data, new());
        var gets = 0;
        w.Hook = (req, _) => req.Method == HttpMethod.Get && req.Headers.Range != null && ++gets == 1
            ? new HttpResponseMessage(HttpStatusCode.PartialContent) { Content = new StreamContent(new Dropping(data[..300])) }
            : null;
        using var s = w.Store.OpenRead($@"{Flat}\f.bin", default);
        var copy = new MemoryStream();
        s.CopyTo(copy);
        Assert.Equal(data, copy.ToArray());
        var ranges = w.BlobRequests.Where(r => r.Headers.ContainsKey("Range")).Select(r => r.Headers["Range"]).ToList();
        Assert.Equal(new[] { "bytes=0-999", "bytes=300-999" }, ranges);
    }

    /// <summary>Gives its bytes, then fails as a dropped connection does.</summary>
    sealed class Dropping(byte[] head) : MemoryStream(head)
    {
        public override int Read(byte[] buffer, int offset, int count)
        {
            var n = base.Read(buffer, offset, count);
            return n > 0 ? n : throw new IOException("connection reset");
        }

        public override int Read(Span<byte> buffer)
        {
            var n = base.Read(buffer);
            return n > 0 ? n : throw new IOException("connection reset");
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) => new(Read(buffer.Span));

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) => Task.FromResult(Read(buffer, offset, count));
    }

    [Fact]
    public void DeleteFolderDeepestFirst()
    {
        var w = new World();
        w.Put("hns", "d", "", folder: true);
        w.Put("hns", "d/e", "", folder: true);
        w.Put("hns", "d/e/f.txt", "f");
        w.Put("hns", "keep.txt", "k");
        w.Store.Delete($@"{Hns}\d", recurse: true, default);
        var deleted = w.BlobRequests.Where(r => r.Method == HttpMethod.Delete).Select(r => r.Url.AbsolutePath).ToList();
        Assert.Equal(new[] { "/c1/d/e/f.txt", "/c1/d/e", "/c1/d" }, deleted);
        Assert.Equal(new[] { "hns/c1/keep.txt" }, w.Blobs.Keys);
    }

    [Fact]
    public void DeleteOfANonEmptyFolderWithoutRecurseIsRefused()
    {
        var w = new World();
        w.Put("acct", "d/a", "a");
        Assert.Throws<IOException>(() => w.Store.Delete($@"{Flat}\d", recurse: false, default));
        Assert.True(w.Blobs.ContainsKey("acct/c1/d/a"));
    }

    [Fact]
    public void DeleteAboveContainersIsNotSupported()
    {
        var w = new World();
        var e = Assert.Throws<NotSupportedException>(() => w.Store.Delete(@"contoso.com\Sub A\acct", true, default));
        Assert.Equal("Tenants, subscriptions and storage accounts cannot be deleted here", e.Message);
    }

    [Fact]
    public void FolderSizeSumsFlatListing()
    {
        var w = new World();
        w.Put("acct", "d/a", "12345");
        w.Put("acct", "d/b/c", "1234567");
        w.Put("acct", "other", "123");
        Assert.Equal(12, w.Store.FolderSize($@"{Flat}\d", default));
        var lists = w.BlobRequests.Where(r => Query(r, "comp") == "list").ToList();
        Assert.Single(lists);
        Assert.Equal("", Query(lists[0], "delimiter"));
        Assert.Equal(15, w.Store.FolderSize(Flat, default));
        Assert.Null(w.Store.FolderSize(@"contoso.com\Sub A\acct", default));
    }

    [Fact]
    public void CreateFolderMakesAContainerOrADirectory()
    {
        var w = new World();
        w.Store.CreateFolder(@"contoso.com\Sub A\acct\newc", default);
        Assert.Contains(w.BlobRequests, r => r.Method == HttpMethod.Put && r.Url.AbsolutePath == "/newc" && Query(r, "restype") == "container");
        w.Store.CreateFolder($@"{Hns}\dir", default);
        Assert.Equal("true", w.Blobs["hns/c1/dir"].Meta["hdi_isfolder"]);
        Assert.Empty(w.Blobs["hns/c1/dir"].Data);
        // A flat account keeps no empty folder: nothing is written.
        var before = w.BlobRequests.Count;
        w.Store.CreateFolder($@"{Flat}\dir", default);
        Assert.Equal(before, w.BlobRequests.Count);
    }

    [Fact]
    public void CopyWithinTheTenantIsCopyFromUrl()
    {
        var w = new World();
        w.Put("acct", "src.txt", "copy me");
        Assert.True(w.Store.TryCopyWithin($@"{Flat}\src.txt", $@"{Hns}\dst.txt", default));
        var put = Assert.Single(w.BlobRequests, r => r.Method == HttpMethod.Put);
        Assert.Equal("https://acct.blob.core.windows.net/c1/src.txt", put.Headers["x-ms-copy-source"]);
        Assert.Equal("copy me", w.Text("hns", "dst.txt"));
        // Not a blob: the caller streams (or reports the missing source).
        Assert.False(w.Store.TryCopyWithin($@"{Flat}\nope.txt", $@"{Flat}\x.txt", default));
    }

    [Fact]
    public void CopyFromUrlOnlyUpTo256MiB_AndNeverForAFolder()
    {
        var w = new World();
        w.Blobs["acct/c1/big.bin"] = new World.Blob([1], new(), AzureStore.MaxCopyFromUrl + 1);
        Assert.Equal(256L << 20, AzureStore.MaxCopyFromUrl);
        Assert.False(w.Store.TryCopyWithin($@"{Flat}\big.bin", $@"{Flat}\copy.bin", default));
        w.Put("acct", "d/a.txt", "a");
        Assert.False(w.Store.TryCopyWithin($@"{Flat}\d", $@"{Flat}\e", default));
        Assert.DoesNotContain(w.BlobRequests, r => r.Method == HttpMethod.Put);
    }

    [Fact]
    public void CopyTimeoutGrowsWithTheSource()
    {
        Assert.Equal(TimeSpan.FromSeconds(30), AzureHttp.CopyTimeoutFor(0));
        Assert.Equal(TimeSpan.FromSeconds(30 + 25.6), AzureHttp.CopyTimeoutFor(256L << 20));
        Assert.Equal(TimeSpan.FromSeconds(30 + 1), AzureHttp.CopyTimeoutFor(10L << 20));
    }

    sealed class Slow : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            await Task.Delay(TimeSpan.FromSeconds(10), ct);
            return new HttpResponseMessage(HttpStatusCode.Created);
        }
    }

    [Fact]
    public void AnExplicitTimeoutReplacesTheBodyTimeout()
    {
        var http = new AzureHttp(new Slow(), new Auth.TokenBroker(new Auth.ITokenSource[] { new CountingSource() }, TimeProvider.System));
        var e = Assert.Throws<AzureRequestException>(() => http.Send(() => new HttpRequestMessage(HttpMethod.Put, "https://acct.blob.core.windows.net/c/x"),
            "t", AzureHttp.StorageResource, default, HttpCompletionOption.ResponseContentRead, TimeSpan.FromMilliseconds(200)));
        Assert.Equal("Timeout", e.Code);
        Assert.Contains("within 0 seconds", e.Message);
    }

    [Fact]
    public void DeleteOfANonEmptyContainerWithoutRecurseIsRefused()
    {
        var w = new World();
        w.Put("acct", "a", "a");
        Assert.Throws<IOException>(() => w.Store.Delete(Flat, recurse: false, default));
        var list = Assert.Single(w.BlobRequests, r => Query(r, "comp") == "list");
        Assert.Equal("1", Query(list, "maxresults"));
        Assert.DoesNotContain(w.BlobRequests, r => r.Method == HttpMethod.Delete);
        w.Store.Delete(Flat, recurse: true, default);
        Assert.Single(w.BlobRequests, r => r.Method == HttpMethod.Delete && Query(r, "restype") == "container");
    }

    /// <summary>The first page of a container listing (no marker) comes back empty with a NextMarker, as Azure
    /// may answer; the page after it is the real listing.</summary>
    static HttpResponseMessage? EmptyFirstPage(HttpRequestMessage req, string prefix)
    {
        var q = System.Web.HttpUtility.ParseQueryString(req.RequestUri!.Query);
        if (q["comp"] != "list" || q["restype"] != "container" || q["marker"] != null || (q["prefix"] ?? "") != prefix) return null;
        return FakeHandler.Text(HttpStatusCode.OK, "<EnumerationResults><Blobs /><NextMarker>m1</NextMarker></EnumerationResults>");
    }

    [Fact]
    public void AnEmptyFirstPageDoesNotMakeAContainerEmpty()
    {
        var w = new World();
        w.Put("acct", "a", "a");
        w.Hook = (req, _) => EmptyFirstPage(req, "");
        Assert.Throws<IOException>(() => w.Store.Delete(Flat, recurse: false, default));
        Assert.DoesNotContain(w.BlobRequests, r => r.Method == HttpMethod.Delete);
        Assert.Equal(2, w.BlobRequests.Count(r => Query(r, "comp") == "list"));
    }

    [Fact]
    public void AnEmptyFirstPageDoesNotMakeAMovedDirectoryEmpty()
    {
        var w = new World();
        w.Put("hns", "d", "", folder: true);
        w.Put("hns", "d/a.txt", "a");
        var s = AzurePath.Parse($@"{Hns}\d");
        var copied = w.Store.Copy(s, AzurePath.Parse($@"{Hns}\moved"), recurse: true, default);
        w.Put("hns", "d/late.txt", "late");
        w.Hook = (req, _) => EmptyFirstPage(req, "d/");
        w.Store.DeleteCopied(s, copied, default);
        Assert.Equal(new[] { "hns/c1/d", "hns/c1/d/late.txt" },
            w.Blobs.Keys.Where(k => k.StartsWith("hns/c1/d", StringComparison.Ordinal)).Order(StringComparer.Ordinal));
    }

    [Fact]
    public void TheStoreWalkFailsOnNamesItCannotAddress()
    {
        var w = new World();
        w.Put("acct", "f//x", "unreachable");
        w.Put("acct", "f/a.txt", "a");
        var e = Assert.Throws<IOException>(() => w.Store.Children($@"{Flat}\f", default).ToList());
        Assert.Equal(@"1 items in Az:\contoso.com\Sub A\acct\c1\f have names Az: cannot address and cannot be copied", e.Message);
    }

    [Fact]
    public void HnsNewFolderLeavesAnExistingDirectoryAndRefusesAFile()
    {
        var w = new World();
        w.Put("hns", "dir", "", folder: true);
        w.Put("hns", "file", "data");
        w.Store.CreateFolder($@"{Hns}\dir", default);
        Assert.Throws<IOException>(() => w.Store.CreateFolder($@"{Hns}\file", default));
        Assert.DoesNotContain(w.BlobRequests, r => r.Method == HttpMethod.Put);
        Assert.Equal("data", w.Text("hns", "file"));
    }

    [Fact]
    public void AMoveDeletesExactlyWhatItCopied()
    {
        var w = new World();
        w.Put("hns", "d", "", folder: true);
        w.Put("hns", "d/a.txt", "a");
        w.Put("hns", "d/e", "", folder: true);
        w.Put("hns", "d/e/b.txt", "b");
        var s = AzurePath.Parse($@"{Hns}\d");
        var copied = w.Store.Copy(s, AzurePath.Parse($@"{Hns}\moved"), recurse: true, default);
        Assert.Equal(new[] { "d/a.txt", "d/e/b.txt" }, copied.Files.Order(StringComparer.Ordinal));
        // Added after the copy: it stays, and so do the directories above it.
        w.Put("hns", "d/e/new.txt", "late");
        w.Store.DeleteCopied(s, copied, default);
        Assert.Equal(new[] { "hns/c1/d", "hns/c1/d/e", "hns/c1/d/e/new.txt" },
            w.Blobs.Keys.Where(k => k.StartsWith("hns/c1/d", StringComparison.Ordinal)).Order(StringComparer.Ordinal));
        Assert.Equal("a", w.Text("hns", "moved/a.txt"));
        Assert.Equal("b", w.Text("hns", "moved/e/b.txt"));
    }

    [Fact]
    public void StatAndChildren()
    {
        var w = new World();
        w.Put("acct", "d/a.txt", "abc");
        var d = w.Store.Stat($@"{Flat}\d", default)!;
        Assert.True(d.IsFolder);
        var a = w.Store.Stat($@"{Flat}\d\a.txt", default)!;
        Assert.Equal(("a.txt", false, 3L), (a.Name, a.IsFolder, a.Length));
        Assert.Null(w.Store.Stat($@"{Flat}\nope", default));
        Assert.Equal(new[] { ("d", true) }, w.Store.Children(Flat, default).Select(e => (e.Name, e.IsFolder)));
    }
}
