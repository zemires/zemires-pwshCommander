// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Text;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class BlobClientTests
{
    static readonly AccountInfo Acct = Fakes.Account();

    [Fact]
    public void BlobUrl_EncodesEachSegment()
    {
        Assert.Equal("https://acct.blob.core.windows.net/c/d/a%20b%23%25%2B.txt", BlobClient.BlobUrl(Acct, "c", "d/a b#%+.txt").AbsoluteUri);
        Assert.Equal("https://acct.blob.core.windows.net/c", BlobClient.ContainerUrl(Acct, "c").AbsoluteUri);
    }

    [Fact]
    public void ListBlobsFollowsMarkers()
    {
        var (http, _, handler) = Fakes.Http((req, _) => FakeHandler.Text(HttpStatusCode.OK, req.RequestUri!.Query.Contains("marker=m1")
            ? "<EnumerationResults><Blobs><Blob><Name>d/b</Name><Properties /></Blob></Blobs><NextMarker /></EnumerationResults>"
            : "<EnumerationResults><Blobs><BlobPrefix><Name>d/x/</Name></BlobPrefix><Blob><Name>d/a</Name><Properties /></Blob></Blobs><NextMarker>m1</NextMarker></EnumerationResults>"));
        var pages = new BlobClient(http, false).ListBlobs(Acct, "t", "c", "d/").ToList();
        Assert.Equal(2, pages.Count);
        Assert.Equal(new[] { "d/a", "d/b" }, pages.SelectMany(p => p.Blobs).Select(b => b.Name));
        var q = handler.Requests[0].Url.Query;
        Assert.Contains("restype=container", q);
        Assert.Contains("comp=list", q);
        Assert.Contains("prefix=d%2F", q);
        Assert.Contains("delimiter=%2F", q);
        Assert.Contains("include=metadata", q);
        Assert.DoesNotContain("marker", q);
        Assert.Equal(AzureHttp.StorageVersion, handler.Requests[0].Headers["x-ms-version"]);
    }

    [Fact]
    public void GetPropertiesNotFoundIsNull()
    {
        var (http, _, _) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.NotFound));
        Assert.Null(new BlobClient(http, false).GetProperties(Acct, "t", "c", "nope"));
    }

    [Fact]
    public void GetPropertiesReadsHeaders()
    {
        var (http, _, handler) = Fakes.Http((_, _) =>
        {
            var r = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent([]) };
            r.Content.Headers.ContentLength = 42;
            r.Content.Headers.ContentType = new("text/plain");
            r.Content.Headers.LastModified = new DateTimeOffset(2026, 12, 15, 10, 0, 0, TimeSpan.Zero);
            r.Headers.ETag = new("\"0x1\"");
            r.Headers.TryAddWithoutValidation("x-ms-blob-type", "BlockBlob");
            r.Headers.TryAddWithoutValidation("x-ms-access-tier", "Cool");
            r.Headers.TryAddWithoutValidation("x-ms-meta-hdi_isfolder", "true");
            return r;
        });
        var b = new BlobClient(http, false).GetProperties(Acct, "t", "c", "d/x")!;
        Assert.Equal(HttpMethod.Head, handler.Requests[0].Method);
        Assert.Equal(42, b.Length);
        Assert.Equal("text/plain", b.ContentType);
        Assert.Equal("Cool", b.AccessTier);
        Assert.Equal("\"0x1\"", b.ETag);
        Assert.True(b.IsDirectoryMarker);
        Assert.Equal(new DateTime(2026, 12, 15, 10, 0, 0, DateTimeKind.Utc), b.LastModifiedUtc);
    }

    [Fact]
    public void OpenRangeSendsRangeHeaderAndStreams()
    {
        var (http, _, handler) = Fakes.Http((_, _) => FakeHandler.Text(HttpStatusCode.PartialContent, "hello", "application/octet-stream"));
        using var s = new BlobClient(http, false).OpenRange(Acct, "t", "c", "b", 10, 5);
        Assert.Equal("bytes=10-14", handler.Requests[0].Headers["Range"]);
        Assert.Equal("hello", new StreamReader(s).ReadToEnd());
    }

    /// <summary>A response body that sends nothing: Read waits until the stream is disposed (then fails), or gives
    /// up after 10 s with 0 so a test that is never unblocked does not hang.</summary>
    sealed class Stalled : Stream
    {
        readonly ManualResetEventSlim disposed = new(false);
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => 0; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => Wait();
        public override int Read(Span<byte> buffer) => Wait();
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) => Task.FromResult(Wait());
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) => new(Wait());
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        int Wait()
        {
            if (disposed.Wait(TimeSpan.FromSeconds(10))) throw new ObjectDisposedException(nameof(Stalled));
            return 0;
        }

        protected override void Dispose(bool disposing)
        {
            disposed.Set();
            base.Dispose(disposing);
        }
    }

    static (BlobClient client, Stalled body) StalledRange(TimeSpan idle)
    {
        var body = new Stalled();
        var (http, _, _) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.PartialContent) { Content = new StreamContent(body) });
        return (new BlobClient(http, false) { ReadIdleTimeout = idle }, body);
    }

    [Fact]
    public void CancellingUnblocksAStalledRangeRead()
    {
        var (client, _) = StalledRange(TimeSpan.FromMinutes(1));
        using var cts = new CancellationTokenSource();
        using var s = client.OpenRange(Acct, "t", "c", "b", 0, 10, cts.Token);
        cts.CancelAfter(200);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        Assert.ThrowsAny<OperationCanceledException>(() => s.Read(new byte[10], 0, 10));
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(5), $"took {watch.Elapsed}");
    }

    [Fact]
    public void AStalledRangeReadTimesOut()
    {
        var (client, _) = StalledRange(TimeSpan.FromMilliseconds(200));
        using var s = client.OpenRange(Acct, "t", "c", "b", 0, 10);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var e = Assert.Throws<AzureRequestException>(() => s.Read(new byte[10], 0, 10));
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(5), $"took {watch.Elapsed}");
        Assert.Equal((0, "Timeout"), (e.Status, e.Code));
        Assert.DoesNotContain("?", e.Message);
    }

    [Fact]
    public void PutBlobSendsBodyAndMetadata_AndResendsAfter401()
    {
        var (http, _, handler) = Fakes.Http((_, n) => n == 1 ? new HttpResponseMessage(HttpStatusCode.Unauthorized) : new HttpResponseMessage(HttpStatusCode.Created));
        using var body = new MemoryStream(Encoding.UTF8.GetBytes("payload"));
        new BlobClient(http, false).PutBlob(Acct, "t", "c", "d/f.txt", body, 7, "text/plain", new Dictionary<string, string> { ["hdi_isfolder"] = "false" });
        Assert.Equal(2, handler.Requests.Count);
        Assert.All(handler.Requests, r =>
        {
            Assert.Equal("payload", r.Body);
            Assert.Equal("BlockBlob", r.Headers["x-ms-blob-type"]);
            Assert.Equal("text/plain", r.Headers["x-ms-blob-content-type"]);
            Assert.Equal("false", r.Headers["x-ms-meta-hdi_isfolder"]);
        });
        Assert.True(body.CanRead); // the caller's stream stays open
    }

    [Fact]
    public void PutBlockAndBlockListAreShaped()
    {
        var (http, _, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.Created));
        var c = new BlobClient(http, false);
        c.PutBlock(Acct, "t", "c", "b", "AAAA", new MemoryStream([1, 2, 3]), 3);
        c.PutBlockList(Acct, "t", "c", "b", ["AAAA", "AAAB"], "text/plain");
        Assert.Contains("comp=block&blockid=AAAA", handler.Requests[0].Url.Query);
        Assert.Contains("comp=blocklist", handler.Requests[1].Url.Query);
        Assert.Equal("<BlockList><Latest>AAAA</Latest><Latest>AAAB</Latest></BlockList>", handler.Requests[1].Body);
    }

    [Fact]
    public void CopyFromUrlSendsSourceWithoutQueryAndBearer()
    {
        var (http, _, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.Created));
        new BlobClient(http, false).CopyFromUrl(Acct, "t", "c", "dst", new Uri("https://other.blob.core.windows.net/s/src.txt?sig=zzz"), "t2");
        var h = handler.Requests[0].Headers;
        Assert.Equal("https://other.blob.core.windows.net/s/src.txt", h["x-ms-copy-source"]);
        Assert.StartsWith("Bearer tok-", h["x-ms-copy-source-authorization"]);
        Assert.Equal("BlockBlob", h["x-ms-blob-type"]);
    }

    [Fact]
    public void DeleteAndContainerCallsUseTheRightVerbs()
    {
        var (http, _, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.Accepted));
        var c = new BlobClient(http, false);
        c.DeleteBlob(Acct, "t", "c", "d/x");
        c.CreateContainer(Acct, "t", "c");
        c.DeleteContainer(Acct, "t", "c");
        Assert.Equal(new[] { HttpMethod.Delete, HttpMethod.Put, HttpMethod.Delete }, handler.Requests.Select(r => r.Method));
        Assert.Equal("/c/d/x", handler.Requests[0].Url.AbsolutePath);
        Assert.Equal("?restype=container", handler.Requests[1].Url.Query);
    }

    [Fact]
    public void PlainHttpEndpointIsRefusedOutsideTestMode()
    {
        var (http, _, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.OK));
        var e = Assert.Throws<AzureRequestException>(() => new BlobClient(http, false).DeleteBlob(Fakes.Account("http://127.0.0.1:9/acct/"), "t", "c", "b"));
        Assert.Equal("InsecureEndpoint", e.Code);
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public void TestModeAllowsLoopbackHttpWithEndpointPath()
    {
        var (http, _, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.Accepted));
        new BlobClient(http, true).DeleteBlob(Fakes.Account("http://127.0.0.1:9/acct/"), "t", "c", "d/x");
        Assert.Equal("http://127.0.0.1:9/acct/c/d/x", handler.Requests[0].Url.AbsoluteUri);
    }

    [Theory]
    [InlineData("d/../x")]
    [InlineData("..")]
    [InlineData("./a")]
    [InlineData("a/.")]
    public void DotSegmentsAreRefused(string blob)
    {
        var e = Assert.Throws<AzureRequestException>(() => BlobClient.BlobUrl(Acct, "c", blob));
        Assert.Equal("UnsupportedName", e.Code);
        Assert.Equal(0, e.Status);
        Assert.Throws<AzureRequestException>(() => BlobClient.ContainerUrl(Acct, ".."));
        Assert.Throws<AzureRequestException>(() => BlobClient.BlobUrl(Acct, "..", "x"));
    }

    [Fact]
    public void TrailingAndInnerDotsAreKept()
    {
        Assert.Equal("https://acct.blob.core.windows.net/c/a.", BlobClient.BlobUrl(Acct, "c", "a.").AbsoluteUri);
        Assert.Equal("https://acct.blob.core.windows.net/c/a..b", BlobClient.BlobUrl(Acct, "c", "a..b").AbsoluteUri);
    }

    [Fact]
    public void PutBlockSendsExactlyLengthBytesFromTheCurrentPosition_AlsoOnRetry()
    {
        var (http, _, handler) = Fakes.Http((_, n) => n == 1 ? new HttpResponseMessage(HttpStatusCode.Unauthorized) : new HttpResponseMessage(HttpStatusCode.Created));
        using var file = new MemoryStream(Encoding.ASCII.GetBytes("0123456789ABCDEF"));
        file.Position = 4;
        new BlobClient(http, false).PutBlock(Acct, "t", "c", "b", "AAAA", file, 6);
        Assert.Equal(2, handler.Requests.Count);
        Assert.All(handler.Requests, r => Assert.Equal("456789", r.Body));
    }

    [Fact]
    public void PutBlobSendsExactlyLength()
    {
        var (http, _, handler) = Fakes.Http((_, _) => new HttpResponseMessage(HttpStatusCode.Created));
        using var file = new MemoryStream(Encoding.ASCII.GetBytes("abcdefghij"));
        new BlobClient(http, false).PutBlob(Acct, "t", "c", "b", file, 3, "text/plain");
        Assert.Equal("abc", handler.Requests[0].Body);
    }
}
