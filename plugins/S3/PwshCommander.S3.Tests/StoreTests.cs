// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Text;
using PwshCommander.S3.Rest;
using Xunit;

namespace PwshCommander.S3.Tests;

public class StoreTests
{
    static readonly CancellationToken None = CancellationToken.None;

    [Fact]
    public void ListsProfilesBucketsFoldersAndObjects()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("data", "a.txt", "A");
        fake.Put("data", "docs/", "");
        fake.Put("data", "docs/b.txt", "BB");
        fake.Put("data", "empty/", "");
        fake.Put("logs", "x", "x");

        Assert.Equal(["p"], catalog.List(S3Path.Parse(""), None).Select(i => i.Name));
        Assert.Equal(["data", "logs"], catalog.List(S3Path.Parse("p"), None).Select(i => i.Name));
        var root = catalog.List(S3Path.Parse(@"p\data"), None);
        Assert.Equal(["docs", "empty", "a.txt"], root.Select(i => i.Name));
        Assert.True(root[0].PSIsContainer);
        Assert.Equal(1, root[2].Length);
        Assert.Equal("s3://data/a.txt", root[2].Uri);
        // A folder's own marker is not a file in it.
        Assert.Equal(["b.txt"], catalog.List(S3Path.Parse(@"p\data\docs"), None).Select(i => i.Name));
        Assert.Empty(catalog.List(S3Path.Parse(@"p\data\empty"), None));
    }

    [Fact]
    public void BucketsCarryTheirRegion()
    {
        var (catalog, fake, _) = Fakes.Catalog("[profile r]\nregion = eu-north-1\n");
        fake.Region = "ap-south-2";
        fake.Put("regional", "k", "v");
        Assert.Equal("ap-south-2", catalog.List(S3Path.Parse("r"), None).Single().Region);
        Assert.Equal("ap-south-2", BucketRegions.Get(catalog.Profile("r"), "regional"));
    }

    [Fact]
    public void ListingsFollowPages()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.PageSize = 2;
        for (var i = 0; i < 5; i++) fake.Put("b", $"f{i}", "x");
        fake.Put("b", "d/x", "x");
        Assert.Equal(6, catalog.List(S3Path.Parse(@"p\b"), None).Count);
    }

    [Fact]
    public void UnaddressableNamesAreLeftOutWithAWarning()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "ok", "x");
        fake.Put("b", "a\\b", "x");
        fake.Put("b", "..", "x");
        fake.Put("b", "x//y", "x");
        var warnings = new List<string>();
        Assert.Equal(["x", "ok"], catalog.List(S3Path.Parse(@"p\b"), None, warnings.Add).Select(i => i.Name));
        Assert.Single(warnings);
        Assert.Contains("2 object(s)", warnings[0]);
        Assert.Throws<IOException>(() => new S3Store(catalog).Children(@"p\b", None).ToList());
    }

    [Fact]
    public void FindsItemsAndPrefersFolders()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "a", "file");
        fake.Put("b", "a/x", "x");
        fake.Put("b", "keys with spaces & ünïcode.txt", "u");
        Assert.True(catalog.Find(S3Path.Parse(@"p\b\a"), None)!.PSIsContainer);
        Assert.Equal(1, catalog.Find(S3Path.Parse(@"p\b\keys with spaces & ünïcode.txt"), None)!.Length);
        Assert.Null(catalog.Find(S3Path.Parse(@"p\b\missing"), None));
        Assert.Null(catalog.Find(S3Path.Parse(@"p\nobucket"), None));
        Assert.Null(catalog.Find(S3Path.Parse(@"nobody"), None));
    }

    [Fact]
    public void ABucketOpenedByPathIsRemembered()
    {
        var (catalog, fake, dir) = Fakes.Catalog();
        fake.Put("hidden", "k", "v");
        fake.DenyListBuckets = true;
        var ex = Assert.Throws<S3Exception>(() => catalog.List(S3Path.Parse("p"), None));
        Assert.Contains("cannot list buckets", ex.Message);

        Assert.NotNull(catalog.Find(S3Path.Parse(@"p\hidden"), None));
        Assert.Contains("hidden", File.ReadAllText(Path.Combine(dir, "s3-buckets.json")));
        var warnings = new List<string>();
        Assert.Equal(["hidden"], catalog.List(S3Path.Parse("p"), None, warnings.Add).Select(i => i.Name));
        Assert.Single(warnings);

        Assert.True(catalog.ForgetBucket(S3Path.Parse(@"p\hidden")));
        Assert.Throws<S3Exception>(() => catalog.List(S3Path.Parse("p"), None));
    }

    [Fact]
    public void SmallWritesArePutAndReadBack()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "keep", "");
        var store = new S3Store(catalog);
        var data = Encoding.UTF8.GetBytes("hello world");
        long seen = 0;
        store.Write(@"p\b\dir\h.txt", new MemoryStream(data), data.Length, null, n => seen = n, None);
        Assert.Equal("hello world", fake.Text("b", "dir/h.txt"));
        Assert.Equal(data.Length, seen);
        using var r = new StreamReader(store.OpenRead(@"p\b\dir\h.txt", None));
        Assert.Equal("hello world", r.ReadToEnd());
        Assert.Equal(data.Length, store.Stat(@"p\b\dir\h.txt", None)!.Length);
        Assert.True(store.Stat(@"p\b\dir", None)!.IsFolder);
    }

    [Fact]
    public void LargeWritesUseMultipartAndReadsUseRanges()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Buckets["b"] = new(StringComparer.Ordinal);
        var store = new S3Store(catalog);
        var data = new byte[S3Store.SmallObject * 2 + 12345];
        Random.Shared.NextBytes(data);
        store.Write(@"p\b\big.bin", new MemoryStream(data), data.Length, null, _ => { }, None);
        Assert.Equal(data, fake.Buckets["b"]["big.bin"].Data);
        Assert.Equal(3, fake.Log.Count(l => l.StartsWith("PUT /b/big.bin?partNumber=", StringComparison.Ordinal)));
        Assert.Empty(fake.Uploads);

        using var s = store.OpenRead(@"p\b\big.bin", None);
        var back = new MemoryStream();
        s.CopyTo(back);
        Assert.Equal(data, back.ToArray());
        Assert.Equal(3, fake.Log.Count(l => l == "GET /b/big.bin"));
    }

    [Fact]
    public void AFailedUploadIsAborted()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Buckets["b"] = new(StringComparer.Ordinal);
        fake.Fail = r => r.RequestUri!.Query.Contains("partNumber=2") ? FakeS3.Error(HttpStatusCode.Forbidden, "AccessDenied") : null;
        var store = new S3Store(catalog);
        var data = new byte[S3Store.SmallObject + 1];
        var ex = Assert.Throws<S3Exception>(() => store.Write(@"p\b\x.bin", new MemoryStream(data), data.Length, null, _ => { }, None));
        Assert.Contains("s3:PutObject", ex.Message);
        Assert.Empty(fake.Uploads);
        Assert.Contains(fake.Log, l => l.StartsWith("DELETE /b/x.bin?uploadId=", StringComparison.Ordinal));
        Assert.False(fake.Buckets["b"].ContainsKey("x.bin"));
    }

    [Fact]
    public void AStoppedUploadIsAbortedAndKeepsTheOldObject()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "x.bin", "old");
        using var cts = new CancellationTokenSource();
        var store = new S3Store(catalog);
        var data = new byte[S3Store.SmallObject * 2];
        Assert.ThrowsAny<OperationCanceledException>(() =>
            store.Write(@"p\b\x.bin", new MemoryStream(data), data.Length, null, n => { if (n >= S3Store.SmallObject) cts.Cancel(); }, cts.Token));
        Assert.Empty(fake.Uploads);
        Assert.Equal("old", fake.Text("b", "x.bin"));
    }

    [Theory]
    [InlineData(1L, 8L << 20)]
    [InlineData(80L << 30, 9L << 20)]
    [InlineData(5L << 40, 525L << 20)]
    public void PartSizes(long length, long expected) => Assert.Equal(expected, S3Store.PartSize(length));

    [Fact]
    public void FoldersDeletesAndSizes()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "d/1", "12");
        fake.Put("b", "d/e/2", "345");
        var store = new S3Store(catalog);
        store.CreateFolder(@"p\b\new", None);
        Assert.True(fake.Buckets["b"].ContainsKey("new/"));
        Assert.True(store.Stat(@"p\b\new", None)!.IsFolder);
        Assert.Equal(5, store.FolderSize(@"p\b\d", None));

        Assert.Throws<IOException>(() => store.Delete(@"p\b\d", false, None));
        store.Delete(@"p\b\d", true, None);
        Assert.DoesNotContain(fake.Buckets["b"].Keys, k => k.StartsWith("d/", StringComparison.Ordinal));
        store.Delete(@"p\b\new", false, None);
        Assert.Empty(fake.Buckets["b"]);
        Assert.Throws<NotSupportedException>(() => store.Delete(@"p\b", true, None));
    }

    [Fact]
    public void CopiesInsideAProfileAreDoneByS3()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "src/a", "A");
        fake.Put("b", "src/", "");
        fake.Put("b", "src/sub/b", "B");
        fake.Buckets["c"] = new(StringComparer.Ordinal);
        var store = new S3Store(catalog);
        Assert.True(store.TryCopyWithin(@"p\b\src\a", @"p\c\a2", None));
        Assert.Equal("A", fake.Text("c", "a2"));

        var copied = store.Copy(S3Path.Parse(@"p\b\src"), S3Path.Parse(@"p\c\dst"), true, None);
        Assert.Equal("B", fake.Text("c", "dst/sub/b"));
        Assert.True(fake.Buckets["c"].ContainsKey("dst/"));
        Assert.DoesNotContain(fake.Log, l => l.StartsWith("GET /b/src/sub/b", StringComparison.Ordinal));
        store.DeleteCopied(S3Path.Parse(@"p\b\src"), copied, None);
        Assert.Empty(fake.Buckets["b"]);
    }

    [Fact]
    public void ARegionRedirectIsFollowedOnce()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "k", "v");
        var tries = 0;
        fake.Fail = r =>
        {
            var auth = r.Headers.GetValues("Authorization").First();
            if (auth.Contains("/eu-west-3/")) return null;
            tries++;
            var resp = FakeS3.Error(HttpStatusCode.MovedPermanently, "PermanentRedirect");
            resp.Headers.Add("x-amz-bucket-region", "eu-west-3");
            return resp;
        };
        Assert.Equal(["k"], catalog.List(S3Path.Parse(@"p\b"), None).Select(i => i.Name));
        Assert.Equal(1, tries);
        catalog.List(S3Path.Parse(@"p\b"), None);
        Assert.Equal(1, tries); // the region is remembered
    }

    [Fact]
    public void ServerErrorsAreRetried()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "k", "v");
        var n = 0;
        fake.Fail = _ => ++n <= 2 ? FakeS3.Error(HttpStatusCode.ServiceUnavailable, "SlowDown") : null;
        Assert.Single(catalog.List(S3Path.Parse(@"p\b"), None));
        Assert.Equal(3, n);
    }

    [Fact]
    public void ErrorsNameThePermissionAndHideSecrets()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "k", "v");
        fake.Fail = _ => FakeS3.Error(HttpStatusCode.Forbidden, "AccessDenied",
            "User arn:aws:iam::1:user/x with key AKIAABCDEFGHIJKLMNOP is not authorized");
        var ex = Assert.Throws<S3Exception>(() => catalog.List(S3Path.Parse(@"p\b"), None));
        Assert.Contains("Needs s3:ListBucket on arn:aws:s3:::b", ex.Message);
        Assert.DoesNotContain("AKIAABCDEFGHIJKLMNOP", ex.Message);
    }

    [Fact]
    public void ExpiredTokenWithLongTermKeysIsNotRetried()
    {
        var (catalog, fake, _) = Fakes.Catalog();
        fake.Put("b", "k", "v");
        var n = 0;
        fake.Fail = _ => ++n == 1 ? FakeS3.Error(HttpStatusCode.BadRequest, "ExpiredToken") : null;
        // Credentials without an expiry are not renewed: the error stays.
        Assert.Throws<S3Exception>(() => catalog.List(S3Path.Parse(@"p\b"), None));
    }
}
