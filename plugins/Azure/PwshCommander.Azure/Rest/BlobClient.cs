// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Xml.Linq;

namespace PwshCommander.Azure.Rest;

/// <summary>The Blob service REST API of one storage account. Every call takes the account (its endpoint comes from
/// ARM, or from a saved connection or the emulator with its credential) and the tenant whose token is used otherwise. Streams given to the put calls must be seekable:
/// a request is built again for the retry after a 401, so the body is read again from where it started, and must hold
/// exactly the stated length from there. The caller's stream is never disposed.</summary>
public sealed class BlobClient
{
    readonly AzureHttp http;
    readonly bool testMode;

    /// <summary>How long a read of a range may wait for data before the response is ended (tests shorten it).</summary>
    internal TimeSpan ReadIdleTimeout { get; init; } = TimeSpan.FromSeconds(30);

    public BlobClient(AzureHttp? http = null, bool? testMode = null)
    {
        this.http = http ?? AzureHttp.Shared;
        this.testMode = testMode ?? Endpoints.TestMode;
    }

    // ---- URLs

    /// <summary>The URL of a container (no query).</summary>
    public static Uri ContainerUrl(AccountInfo acct, string container)
    {
        CheckName(container);
        return new($"{Root(acct)}/{Uri.EscapeDataString(container)}");
    }

    /// <summary>The URL of a blob (no query): each segment escaped, the slashes between them kept.</summary>
    public static Uri BlobUrl(AccountInfo acct, string container, string blob)
    {
        CheckName(container);
        CheckName(blob);
        return new($"{Root(acct)}/{Uri.EscapeDataString(container)}/{string.Join('/', blob.Split('/').Select(Uri.EscapeDataString))}");
    }

    /// <summary>A segment of <c>.</c> or <c>..</c> would be collapsed by <see cref="Uri"/> and address another object.</summary>
    static void CheckName(string name)
    {
        if (name.Split('/').Any(seg => seg is "." or ".."))
            throw new AzureRequestException(0, "UnsupportedName",
                $"UnsupportedName: \"{name}\" has a \".\" or \"..\" path segment, which Azure Blob Storage URLs cannot address.");
    }

    static string Root(AccountInfo acct) => acct.BlobEndpoint.AbsoluteUri.TrimEnd('/');

    static Uri WithQuery(Uri url, params (string key, string? value)[] query)
    {
        var parts = query.Where(q => q.value != null).Select(q => $"{q.key}={Uri.EscapeDataString(q.value!)}").ToList();
        return parts.Count == 0 ? url : new Uri($"{url.AbsoluteUri}?{string.Join('&', parts)}");
    }

    Uri Service(AccountInfo acct)
    {
        // A connection may use http on this PC (an emulator).
        if (!ArmClient.EndpointAllowed(acct.BlobEndpoint, testMode || acct.Connection != null))
            throw new AzureRequestException(0, "InsecureEndpoint", $"InsecureEndpoint: the blob endpoint of {acct.Name} is not https.");
        return new Uri(Root(acct) + "/");
    }

    Uri Container(AccountInfo acct, string container) { Service(acct); return ContainerUrl(acct, container); }

    Uri Blob(AccountInfo acct, string container, string blob) { Service(acct); return BlobUrl(acct, container, blob); }

    HttpResponseMessage Send(AccountInfo acct, Func<HttpRequestMessage> make, string tenantId, CancellationToken ct,
        HttpCompletionOption opt = HttpCompletionOption.ResponseContentRead) =>
        http.Send(make, tenantId, AzureHttp.StorageResource, ct, opt, credential: acct.Credential);

    HttpResponseMessage Send(AccountInfo acct, HttpMethod method, Uri url, string tenantId, CancellationToken ct) =>
        Send(acct, () => new HttpRequestMessage(method, url), tenantId, ct);

    // ---- listings

    /// <summary>Every container of the account (all pages, read as the caller enumerates).</summary>
    public IEnumerable<ContainerInfo> ListContainers(AccountInfo acct, string tenantId, CancellationToken ct = default)
    {
        var service = Service(acct);
        string? marker = null;
        do
        {
            var url = WithQuery(service, ("comp", "list"), ("marker", marker));
            ContainerPage page;
            using (var r = Send(acct, HttpMethod.Get, url, tenantId, ct))
            using (var s = r.Content.ReadAsStream(ct))
                page = BlobXml.ParseContainers(s);
            foreach (var c in page.Containers) yield return c;
            marker = page.NextMarker;
        } while (marker != null);
    }

    /// <summary>One page after the other of a listing (prefixes = folders, blobs, with metadata so directory markers
    /// show). <paramref name="marker"/> resumes after an earlier page.</summary>
    public IEnumerable<BlobPage> ListBlobs(AccountInfo acct, string tenantId, string container, string prefix,
        string? delimiter = "/", string? marker = null, CancellationToken ct = default, int? maxResults = null)
    {
        var baseUrl = Container(acct, container);
        do
        {
            var url = WithQuery(baseUrl, ("restype", "container"), ("comp", "list"),
                ("prefix", string.IsNullOrEmpty(prefix) ? null : prefix), ("delimiter", string.IsNullOrEmpty(delimiter) ? null : delimiter),
                ("marker", marker), ("maxresults", maxResults?.ToString(CultureInfo.InvariantCulture)), ("include", "metadata"));
            BlobPage page;
            using (var r = Send(acct, HttpMethod.Get, url, tenantId, ct))
            using (var s = r.Content.ReadAsStream(ct))
                page = BlobXml.ParseBlobs(s);
            yield return page;
            marker = page.NextMarker;
        } while (marker != null);
    }

    // ---- one blob

    /// <summary>The blob's properties, or null when there is no such blob (or container).</summary>
    public BlobInfo? GetProperties(AccountInfo acct, string tenantId, string container, string blob, CancellationToken ct = default)
    {
        var url = Blob(acct, container, blob);
        try
        {
            using var r = Send(acct, HttpMethod.Head, url, tenantId, ct);
            var h = r.Content.Headers;
            var folder = r.Headers.TryGetValues("x-ms-meta-hdi_isfolder", out var m) && m.Any(v => v.Equals("true", StringComparison.OrdinalIgnoreCase));
            return new BlobInfo(blob, h.ContentLength ?? 0, h.LastModified?.UtcDateTime ?? default, h.ContentType?.ToString(),
                Header(r, "x-ms-access-tier"), Header(r, "x-ms-blob-type") ?? "BlockBlob", r.Headers.ETag?.Tag ?? "", folder);
        }
        catch (AzureRequestException e) when (e.Status == 404) { return null; }
    }

    /// <summary>The bytes [offset, offset + count) as a stream; disposing it ends the response. The 30 s cover the
    /// headers; a read that drops later throws from the stream (the caller retries the range). A read stops when
    /// <paramref name="ct"/> is cancelled (<see cref="OperationCanceledException"/>) or when no data comes for
    /// <see cref="ReadIdleTimeout"/> (<see cref="AzureRequestException"/> "Timeout"): the response is ended, which
    /// unblocks it.</summary>
    public Stream OpenRange(AccountInfo acct, string tenantId, string container, string blob, long offset, long count, CancellationToken ct = default)
    {
        var url = Blob(acct, container, blob);
        var response = Send(acct, () =>
        {
            var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.Range = new RangeHeaderValue(offset, offset + count - 1);
            return req;
        }, tenantId, ct, HttpCompletionOption.ResponseHeadersRead);
        try { return new ResponseStream(response, response.Content.ReadAsStream(ct), ct, ReadIdleTimeout, url); }
        catch { response.Dispose(); throw; }
    }

    /// <summary>Put Blob: the whole blob in one request (up to 8 MiB; larger goes through blocks).</summary>
    public void PutBlob(AccountInfo acct, string tenantId, string container, string blob, Stream content, long length,
        string contentType, IDictionary<string, string>? metadata = null, CancellationToken ct = default)
    {
        var url = Blob(acct, container, blob);
        var start = Start(content);
        using var _ = Send(acct, () =>
        {
            var req = new HttpRequestMessage(HttpMethod.Put, url) { Content = Body(content, start, length) };
            req.Headers.TryAddWithoutValidation("x-ms-blob-type", "BlockBlob");
            req.Headers.TryAddWithoutValidation("x-ms-blob-content-type", string.IsNullOrEmpty(contentType) ? "application/octet-stream" : contentType);
            if (metadata != null)
                foreach (var (k, v) in metadata) req.Headers.TryAddWithoutValidation("x-ms-meta-" + k, v);
            return req;
        }, tenantId, ct);
    }

    /// <summary>Put Block: one block of a blob not yet committed. All ids of a blob must have the same length.</summary>
    public void PutBlock(AccountInfo acct, string tenantId, string container, string blob, string blockId, Stream content,
        int length, CancellationToken ct = default)
    {
        var url = WithQuery(Blob(acct, container, blob), ("comp", "block"), ("blockid", blockId));
        var start = Start(content);
        using var _ = Send(acct, () => new HttpRequestMessage(HttpMethod.Put, url) { Content = Body(content, start, length) }, tenantId, ct);
    }

    /// <summary>Put Block List: commits the blocks, in this order.</summary>
    public void PutBlockList(AccountInfo acct, string tenantId, string container, string blob, IReadOnlyList<string> ids,
        string contentType, CancellationToken ct = default)
    {
        var url = WithQuery(Blob(acct, container, blob), ("comp", "blocklist"));
        var xml = new XDocument(new XElement("BlockList", ids.Select(id => new XElement("Latest", id)))).ToString(SaveOptions.DisableFormatting);
        var bytes = Encoding.UTF8.GetBytes(xml);
        using var _ = Send(acct, () =>
        {
            var req = new HttpRequestMessage(HttpMethod.Put, url) { Content = new ByteArrayContent(bytes) };
            req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/xml");
            req.Headers.TryAddWithoutValidation("x-ms-blob-content-type", string.IsNullOrEmpty(contentType) ? "application/octet-stream" : contentType);
            return req;
        }, tenantId, ct);
    }

    public void DeleteBlob(AccountInfo acct, string tenantId, string container, string blob, CancellationToken ct = default)
    {
        using var _ = Send(acct, HttpMethod.Delete, Blob(acct, container, blob), tenantId, ct);
    }

    public void CreateContainer(AccountInfo acct, string tenantId, string container, CancellationToken ct = default)
    {
        var url = WithQuery(Container(acct, container), ("restype", "container"));
        using var _ = Send(acct, () => new HttpRequestMessage(HttpMethod.Put, url) { Content = new ByteArrayContent([]) }, tenantId, ct);
    }

    public void DeleteContainer(AccountInfo acct, string tenantId, string container, CancellationToken ct = default)
    {
        var url = WithQuery(Container(acct, container), ("restype", "container"));
        using var _ = Send(acct, HttpMethod.Delete, url, tenantId, ct);
    }

    /// <summary>Put Blob From URL: the service reads <paramref name="source"/> (a blob of any account the token of
    /// <paramref name="sourceTenant"/> may read, or with <paramref name="sourceCredential"/> one a SAS opens or that
    /// is public) and writes the blob; nothing passes through this machine.
    /// <paramref name="sourceLength"/>, when known, sets the request's timeout (<see cref="AzureHttp.CopyTimeoutFor"/>):
    /// the service answers only once it has copied.</summary>
    public void CopyFromUrl(AccountInfo acct, string tenantId, string container, string blob, Uri source, string? sourceTenant,
        CancellationToken ct = default, long? sourceLength = null, Auth.StorageCredential? sourceCredential = null)
    {
        var url = Blob(acct, container, blob);
        var from = AzureRequestException.WithoutQuery(source);
        if (sourceCredential is Auth.SasCredential sas) from = sas.AddTo(new Uri(from)).AbsoluteUri;
        else if (sourceCredential is not (null or Auth.AnonymousCredential)) throw new NotSupportedException("The service cannot read this source.");
        using var _ = http.Send(() =>
        {
            var req = new HttpRequestMessage(HttpMethod.Put, url) { Content = new ByteArrayContent([]) };
            req.Headers.TryAddWithoutValidation("x-ms-blob-type", "BlockBlob");
            req.Headers.TryAddWithoutValidation("x-ms-copy-source", from);
            if (sourceCredential == null) req.Headers.TryAddWithoutValidation("x-ms-copy-source-authorization",
                "Bearer " + http.Token(sourceTenant ?? tenantId, AzureHttp.StorageResource, ct));
            return req;
        }, tenantId, AzureHttp.StorageResource, ct, HttpCompletionOption.ResponseContentRead,
            sourceLength is { } n ? AzureHttp.CopyTimeoutFor(n) : null, acct.Credential);
    }

    /// <summary>Whether the account has a hierarchical namespace, asked of the Blob service itself (Get Account
    /// Information, on the container when one is given); false when the credential may not ask.</summary>
    public bool HasHierarchicalNamespace(AccountInfo acct, string tenantId, string? container, CancellationToken ct = default)
    {
        var url = WithQuery(container == null ? Service(acct) : Container(acct, container), ("restype", "account"), ("comp", "properties"));
        try
        {
            using var r = Send(acct, HttpMethod.Get, url, tenantId, ct);
            return string.Equals(Header(r, "x-ms-is-hns-enabled"), "true", StringComparison.OrdinalIgnoreCase);
        }
        catch (AzureRequestException e) when (e.Status is >= 400 and < 500) { return false; }
    }

    // ---- helpers

    static string? Header(HttpResponseMessage r, string name) =>
        r.Headers.TryGetValues(name, out var v) ? v.FirstOrDefault() : null;

    static long Start(Stream s)
    {
        if (!s.CanSeek) throw new ArgumentException("The content stream must be seekable (a request may be sent again).", nameof(s));
        return s.Position;
    }

    static HttpContent Body(Stream s, long start, long length)
    {
        var c = new ExactContent(s, start, length);
        c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        return c;
    }

    /// <summary>Exactly <c>length</c> bytes of the caller's stream from <c>start</c> (read again from there for every
    /// send, so the 401 retry sends the same bytes); the stream stays open and may hold more.</summary>
    sealed class ExactContent(Stream stream, long start, long length) : HttpContent
    {
        protected override bool TryComputeLength(out long l) { l = length; return true; }

        protected override void SerializeToStream(Stream target, TransportContext? context, CancellationToken ct) =>
            SerializeToStreamAsync(target, context, ct).GetAwaiter().GetResult();

        protected override Task SerializeToStreamAsync(Stream target, TransportContext? context) =>
            SerializeToStreamAsync(target, context, CancellationToken.None);

        protected override async Task SerializeToStreamAsync(Stream target, TransportContext? context, CancellationToken ct)
        {
            stream.Position = start;
            var buffer = new byte[81920];
            var left = length;
            while (left > 0)
            {
                var n = await stream.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, left)), ct).ConfigureAwait(false);
                if (n == 0) throw new IOException("The content stream ended before the stated length.");
                await target.WriteAsync(buffer.AsMemory(0, n), ct).ConfigureAwait(false);
                left -= n;
            }
        }
    }

    /// <summary>The response body; disposing it disposes the response too. Cancelling the token, or a read that gets
    /// no data for the idle time, ends the response, so a read blocked on a stalled connection returns (throws).</summary>
    sealed class ResponseStream : Stream
    {
        readonly HttpResponseMessage response;
        readonly Stream inner;
        readonly CancellationToken ct;
        readonly TimeSpan idle;
        readonly Uri url;
        readonly CancellationTokenRegistration cancel;
        readonly Timer timer;
        volatile bool timedOut;
        int ended;

        public ResponseStream(HttpResponseMessage response, Stream inner, CancellationToken ct, TimeSpan idle, Uri url)
        {
            this.response = response;
            this.inner = inner;
            this.ct = ct;
            this.idle = idle;
            this.url = url;
            timer = new Timer(_ => { timedOut = true; End(); }, null, Timeout.Infinite, Timeout.Infinite);
            cancel = ct.Register(End);
        }

        /// <summary>Ends the response (once): a pending read on it fails.</summary>
        void End()
        {
            if (Interlocked.Exchange(ref ended, 1) != 0) return;
            try { inner.Dispose(); } catch { /* ending only */ }
            try { response.Dispose(); } catch { /* ending only */ }
        }

        int Guard(Func<int> read)
        {
            ct.ThrowIfCancellationRequested();
            timer.Change(idle, Timeout.InfiniteTimeSpan);
            int n;
            try { n = read(); }
            catch (Exception) when (ct.IsCancellationRequested) { throw new OperationCanceledException(ct); }
            catch (Exception) when (timedOut) { throw Timedout(); }
            finally { timer.Change(Timeout.Infinite, Timeout.Infinite); }
            if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
            if (timedOut) throw Timedout();
            return n;
        }

        AzureRequestException Timedout() =>
            new(0, "Timeout", $"Timeout: Azure sent no data for {Math.Max(1, (int)idle.TotalSeconds)} seconds (GET {AzureRequestException.WithoutQuery(url)}).");

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => Guard(() => inner.Read(buffer, offset, count));
        public override int Read(Span<byte> buffer)
        {
            // A span cannot be captured by the lambda: read into a pooled array of its size.
            var count = buffer.Length;
            var rent = System.Buffers.ArrayPool<byte>.Shared.Rent(count);
            try
            {
                var n = Guard(() => inner.Read(rent, 0, count));
                rent.AsSpan(0, n).CopyTo(buffer);
                return n;
            }
            finally { System.Buffers.ArrayPool<byte>.Shared.Return(rent); }
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                cancel.Dispose();
                timer.Dispose();
                End();
            }
            base.Dispose(disposing);
        }
    }
}
