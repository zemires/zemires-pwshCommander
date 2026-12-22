// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using PwshCommander.S3.Config;

namespace PwshCommander.S3.Rest;

public enum BucketAccess { Missing, Exists, Denied }

/// <summary>
/// The S3 REST operations the drive uses (ListObjectsV2, ranged GetObject, PutObject, multipart uploads, server-side
/// copies, deletes), one request at a time on the calling thread, through <see cref="S3Http"/>.
/// </summary>
public sealed class S3Client(S3Http http)
{
    static readonly Lazy<S3Client> shared = new(() => new S3Client(S3Http.Shared));

    public static S3Client Shared => shared.Value;

    public S3Http Http => http;

    /// <summary>How long a ranged read may wait for data before the response is ended (tests shorten it).</summary>
    internal TimeSpan ReadIdleTimeout { get; init; } = TimeSpan.FromSeconds(30);

    static string BucketArn(string bucket) => $"arn:aws:s3:::{bucket}";
    static string ObjectArn(string bucket, string key) => $"arn:aws:s3:::{bucket}/{key}";

    static KeyValuePair<string, string?> Q(string k, string? v = null) => new(k, v);

    // ---- buckets

    /// <summary>Every bucket the profile may list (all pages).</summary>
    public IEnumerable<BucketInfo> ListBuckets(AwsProfile p, CancellationToken ct)
    {
        string? token = null;
        do
        {
            var query = new List<KeyValuePair<string, string?>> { Q("max-buckets", "1000") };
            if (token != null) query.Add(Q("continuation-token", token));
            BucketPage page;
            using (var r = http.Send(new S3Request(p, "GET", null, "") { Query = query, Action = "s3:ListAllMyBuckets", Resource = "arn:aws:s3:::*" }, ct))
            using (var s = r.Content.ReadAsStream(ct))
                page = S3Xml.ParseBuckets(s);
            foreach (var b in page.Buckets)
            {
                if (b.Region != null && p.EndpointUrl == null) BucketRegions.Set(p, b.Name, b.Region);
                yield return b;
            }
            token = page.ContinuationToken;
        } while (token != null);
    }

    /// <summary>Whether a bucket exists (its region is learnt on the way): Denied when it exists but the profile may
    /// not list it.</summary>
    public BucketAccess HeadBucket(AwsProfile p, string bucket, CancellationToken ct)
    {
        try
        {
            using var _ = http.Send(new S3Request(p, "HEAD", bucket, "") { Action = "s3:ListBucket", Resource = BucketArn(bucket) }, ct);
            return BucketAccess.Exists;
        }
        catch (S3Exception e) when (e.Status == 404) { return BucketAccess.Missing; }
        catch (S3Exception e) when (e.Status is 403 or 301) { return BucketAccess.Denied; }
    }

    // ---- listings

    /// <summary>ListObjectsV2, one page after the other (keys URL-encoded on the wire, decoded here).</summary>
    public IEnumerable<ObjectPage> ListObjects(AwsProfile p, string bucket, string prefix, string? delimiter, CancellationToken ct, int? maxKeys = null)
    {
        string? token = null;
        do
        {
            var query = new List<KeyValuePair<string, string?>> { Q("list-type", "2"), Q("encoding-type", "url") };
            if (prefix.Length > 0) query.Add(Q("prefix", prefix));
            if (!string.IsNullOrEmpty(delimiter)) query.Add(Q("delimiter", delimiter));
            if (maxKeys is { } m) query.Add(Q("max-keys", m.ToString(CultureInfo.InvariantCulture)));
            if (token != null) query.Add(Q("continuation-token", token));
            ObjectPage page;
            using (var r = http.Send(new S3Request(p, "GET", bucket, "") { Query = query, Action = "s3:ListBucket", Resource = BucketArn(bucket) }, ct))
            using (var s = r.Content.ReadAsStream(ct))
                page = S3Xml.ParseObjects(s);
            yield return page;
            token = maxKeys == null ? page.NextToken : null;
        } while (token != null);
    }

    // ---- one object

    /// <summary>The object's size, time, ETag, storage class and type, or null when there is none.</summary>
    public ObjectInfo? HeadObject(AwsProfile p, string bucket, string key, CancellationToken ct)
    {
        try
        {
            using var r = http.Send(new S3Request(p, "HEAD", bucket, key) { Action = "s3:GetObject", Resource = ObjectArn(bucket, key) }, ct);
            var h = r.Content.Headers;
            var storage = r.Headers.TryGetValues("x-amz-storage-class", out var sc) ? sc.FirstOrDefault() : null;
            return new ObjectInfo(key, h.ContentLength ?? 0, h.LastModified?.UtcDateTime ?? default, r.Headers.ETag?.Tag, storage ?? "STANDARD",
                h.ContentType?.ToString());
        }
        catch (S3Exception e) when (e.Status == 404) { return null; }
    }

    /// <summary>The bytes [offset, offset + count) as a stream; disposing it ends the response. A read stops when
    /// <paramref name="ct"/> is cancelled or no data comes for <see cref="ReadIdleTimeout"/>.</summary>
    public Stream OpenRange(AwsProfile p, string bucket, string key, long offset, long count, CancellationToken ct)
    {
        var req = new S3Request(p, "GET", bucket, key) { Action = "s3:GetObject", Resource = ObjectArn(bucket, key) };
        if (count > 0) req.Headers["range"] = $"bytes={offset}-{offset + count - 1}";
        var response = http.Send(req, ct, HttpCompletionOption.ResponseHeadersRead);
        try { return new ResponseStream(response, response.Content.ReadAsStream(ct), ct, ReadIdleTimeout, $"s3://{bucket}/{key}"); }
        catch { response.Dispose(); throw; }
    }

    // ---- writing

    public void Put(AwsProfile p, string bucket, string key, byte[] body, int length, string contentType, Action<long>? progress, CancellationToken ct)
    {
        var req = new S3Request(p, "PUT", bucket, key)
        {
            Body = body, Length = length, Progress = progress, Action = "s3:PutObject", Resource = ObjectArn(bucket, key),
        };
        req.Headers["content-type"] = contentType;
        using var _ = http.Send(req, ct);
    }

    public string CreateMultipart(AwsProfile p, string bucket, string key, string contentType, CancellationToken ct)
    {
        var req = new S3Request(p, "POST", bucket, key) { Query = [Q("uploads")], Idempotent = false, Action = "s3:PutObject", Resource = ObjectArn(bucket, key) };
        req.Headers["content-type"] = contentType;
        using var r = http.Send(req, ct);
        using var s = r.Content.ReadAsStream(ct);
        return S3Xml.Find(s, "UploadId") is { Length: > 0 } id ? id
            : throw new S3Exception(0, "UnexpectedAnswer", "UnexpectedAnswer: CreateMultipartUpload gave no UploadId.");
    }

    /// <summary>Uploads one part (1-based number); returns its ETag.</summary>
    public string UploadPart(AwsProfile p, string bucket, string key, string uploadId, int number, byte[] body, int length,
        Action<long>? progress, CancellationToken ct)
    {
        var req = new S3Request(p, "PUT", bucket, key)
        {
            Query = [Q("partNumber", number.ToString(CultureInfo.InvariantCulture)), Q("uploadId", uploadId)],
            Body = body, Length = length, Progress = progress, Action = "s3:PutObject", Resource = ObjectArn(bucket, key),
        };
        using var r = http.Send(req, ct);
        var etag = r.Headers.ETag?.Tag ?? (r.Headers.TryGetValues("ETag", out var e) ? e.FirstOrDefault() : null);
        return string.IsNullOrEmpty(etag) ? throw new S3Exception(0, "UnexpectedAnswer", "UnexpectedAnswer: UploadPart gave no ETag.") : etag;
    }

    public void CompleteMultipart(AwsProfile p, string bucket, string key, string uploadId, IReadOnlyList<string> etags, CancellationToken ct)
    {
        var xml = new XDocument(new XElement("CompleteMultipartUpload",
            etags.Select((e, i) => new XElement("Part", new XElement("PartNumber", i + 1), new XElement("ETag", e))))).ToString(SaveOptions.DisableFormatting);
        var body = Encoding.UTF8.GetBytes(xml);
        var req = new S3Request(p, "POST", bucket, key)
        {
            Query = [Q("uploadId", uploadId)], Body = body, Length = body.Length, Action = "s3:PutObject", Resource = ObjectArn(bucket, key),
            // S3 may assemble a large object for minutes before it answers.
            Timeout = TimeSpan.FromMinutes(10),
        };
        req.Headers["content-type"] = "application/xml";
        using var r = http.Send(req, ct);
        ThrowIfErrorBody(r, req, ct);
    }

    /// <summary>Drops an unfinished upload and its parts (best effort, never throws): parts left behind are billed.</summary>
    public void AbortMultipart(AwsProfile p, string bucket, string key, string uploadId)
    {
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            using var _ = http.Send(new S3Request(p, "DELETE", bucket, key)
            {
                Query = [Q("uploadId", uploadId)], Action = "s3:AbortMultipartUpload", Resource = ObjectArn(bucket, key),
            }, cts.Token);
        }
        catch (Exception) { /* best effort */ }
    }

    // ---- copies inside S3

    static string CopySource(string bucket, string key) => "/" + SigV4.Encode(bucket) + "/" + SigV4.EncodePath(key);

    /// <summary>CopyObject (S3 copies before it answers; up to 5 GiB).</summary>
    public void CopyObject(AwsProfile p, string srcBucket, string srcKey, string dstBucket, string dstKey, long length, CancellationToken ct)
    {
        var req = new S3Request(p, "PUT", dstBucket, dstKey)
        {
            Action = "s3:PutObject", Resource = ObjectArn(dstBucket, dstKey), Timeout = AwsHttp.CopyTimeoutFor(length),
        };
        req.Headers["x-amz-copy-source"] = CopySource(srcBucket, srcKey);
        using var r = http.Send(req, ct);
        ThrowIfErrorBody(r, req, ct);
    }

    /// <summary>UploadPartCopy: a byte range of another object as one part of an upload; returns its ETag.</summary>
    public string UploadPartCopy(AwsProfile p, string srcBucket, string srcKey, string dstBucket, string dstKey, string uploadId, int number,
        long from, long to, CancellationToken ct)
    {
        var req = new S3Request(p, "PUT", dstBucket, dstKey)
        {
            Query = [Q("partNumber", number.ToString(CultureInfo.InvariantCulture)), Q("uploadId", uploadId)],
            Action = "s3:PutObject", Resource = ObjectArn(dstBucket, dstKey), Timeout = AwsHttp.CopyTimeoutFor(to - from + 1),
        };
        req.Headers["x-amz-copy-source"] = CopySource(srcBucket, srcKey);
        req.Headers["x-amz-copy-source-range"] = $"bytes={from}-{to}";
        using var r = http.Send(req, ct);
        var text = r.Content.ReadAsStringAsync(ct).GetAwaiter().GetResult();
        var (code, message, _) = S3Exception.ParseBody(text);
        if (code != null) throw new S3Exception(500, code, $"{code}: {message} (s3://{dstBucket}/{dstKey})");
        using var s = new MemoryStream(Encoding.UTF8.GetBytes(text));
        return S3Xml.Find(s, "ETag") ?? throw new S3Exception(0, "UnexpectedAnswer", "UnexpectedAnswer: UploadPartCopy gave no ETag.");
    }

    // ---- deletes

    public void DeleteObject(AwsProfile p, string bucket, string key, CancellationToken ct)
    {
        try
        {
            using var _ = http.Send(new S3Request(p, "DELETE", bucket, key) { Action = "s3:DeleteObject", Resource = ObjectArn(bucket, key) }, ct);
        }
        catch (S3Exception e) when (e.Status == 404) { }
    }

    public const int MaxDeleteBatch = 1000;

    /// <summary>DeleteObjects for up to 1000 keys; a key S3 could not delete fails the call (the rest are gone).</summary>
    public void DeleteObjects(AwsProfile p, string bucket, IReadOnlyList<string> keys, CancellationToken ct)
    {
        if (keys.Count == 0) return;
        if (keys.Count > MaxDeleteBatch) throw new ArgumentException("At most 1000 keys per DeleteObjects.", nameof(keys));
        var xml = new XDocument(new XElement("Delete", new XElement("Quiet", "true"),
            keys.Select(k => new XElement("Object", new XElement("Key", k))))).ToString(SaveOptions.DisableFormatting);
        var body = Encoding.UTF8.GetBytes(xml);
        var req = new S3Request(p, "POST", bucket, "")
        {
            Query = [Q("delete")], Body = body, Length = body.Length, Action = "s3:DeleteObject", Resource = ObjectArn(bucket, "*"),
        };
        req.Headers["content-type"] = "application/xml";
        req.Headers["content-md5"] = Convert.ToBase64String(MD5.HashData(body));
        using var r = http.Send(req, ct);
        using var s = r.Content.ReadAsStream(ct);
        var errors = S3Xml.ParseDeleteErrors(s).Where(e => e.Code != "NoSuchKey").ToList();
        if (errors.Count > 0)
        {
            var first = errors[0];
            var more = errors.Count > 1 ? $" (and {errors.Count - 1} more)" : "";
            var hint = first.Code == "AccessDenied" ? $". Needs s3:DeleteObject on {ObjectArn(bucket, first.Key)}." : "";
            throw new S3Exception(first.Code == "AccessDenied" ? 403 : 500, first.Code,
                $"{first.Code}: could not delete s3://{bucket}/{first.Key}{more}: {first.Message}{hint}");
        }
    }

    /// <summary>CompleteMultipartUpload and CopyObject may answer 200 with an error in the body.</summary>
    static void ThrowIfErrorBody(HttpResponseMessage r, S3Request req, CancellationToken ct)
    {
        var text = r.Content.ReadAsStringAsync(ct).GetAwaiter().GetResult();
        if (!text.Contains("<Error", StringComparison.Ordinal)) return;
        var (code, message, _) = S3Exception.ParseBody(text);
        if (code != null) throw new S3Exception(500, code, $"{code}: {message} (s3://{req.Bucket}/{req.Key})");
    }

    /// <summary>The response body; disposing it disposes the response too. Cancelling the token, or a read that gets
    /// no data for the idle time, ends the response, so a read blocked on a stalled connection returns (throws).</summary>
    sealed class ResponseStream : Stream
    {
        readonly HttpResponseMessage response;
        readonly Stream inner;
        readonly CancellationToken ct;
        readonly TimeSpan idle;
        readonly string what;
        readonly CancellationTokenRegistration cancel;
        readonly Timer timer;
        volatile bool timedOut;
        int ended;

        public ResponseStream(HttpResponseMessage response, Stream inner, CancellationToken ct, TimeSpan idle, string what)
        {
            this.response = response;
            this.inner = inner;
            this.ct = ct;
            this.idle = idle;
            this.what = what;
            timer = new Timer(_ => { timedOut = true; End(); }, null, Timeout.Infinite, Timeout.Infinite);
            cancel = ct.Register(End);
        }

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

        S3Exception Timedout() => new(0, "Timeout", $"Timeout: S3 sent no data for {Math.Max(1, (int)idle.TotalSeconds)} seconds ({what}).");

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => Guard(() => inner.Read(buffer, offset, count));
        public override int Read(Span<byte> buffer)
        {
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
