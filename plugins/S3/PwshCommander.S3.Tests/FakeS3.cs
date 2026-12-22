// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using PwshCommander.S3.Auth;
using PwshCommander.S3.Config;
using PwshCommander.S3.Rest;

namespace PwshCommander.S3.Tests;

/// <summary>
/// An in-memory S3 behind an <see cref="HttpMessageHandler"/>, path style at the root of <see cref="Url"/> (as the
/// plugin's test mode sends). Every request's SigV4 signature is checked against <see cref="Secret"/>, and the body's
/// SHA-256 against x-amz-content-sha256. <see cref="Fail"/> may answer a request first (failure injection).
/// </summary>
sealed class FakeS3 : HttpMessageHandler
{
    public static readonly Uri Url = new("http://127.0.0.1:9/");
    public const string KeyId = "AKIDFAKE00000001";
    public const string Secret = "fake-secret";

    public sealed record Obj(byte[] Data, DateTime Modified, string ContentType);

    public sealed record Upload(string Bucket, string Key, Dictionary<int, byte[]> Parts);

    public readonly Dictionary<string, SortedDictionary<string, Obj>> Buckets = new(StringComparer.Ordinal);
    public readonly Dictionary<string, Upload> Uploads = new(StringComparer.Ordinal);
    public readonly List<string> Log = [];
    public Func<HttpRequestMessage, HttpResponseMessage?>? Fail;
    public int PageSize = 1000;
    public bool DenyListBuckets;
    public string? Region;
    int nextUpload;

    public void Put(string bucket, string key, string text) => Put(bucket, key, Encoding.UTF8.GetBytes(text));

    public void Put(string bucket, string key, byte[] data)
    {
        if (!Buckets.TryGetValue(bucket, out var b)) Buckets[bucket] = b = new(StringComparer.Ordinal);
        b[key] = new Obj(data, new DateTime(2026, 1, 2, 3, 4, 5, DateTimeKind.Utc), "application/octet-stream");
    }

    public string Text(string bucket, string key) => Encoding.UTF8.GetString(Buckets[bucket][key].Data);

    static HttpResponseMessage Xml(HttpStatusCode status, XElement body) =>
        new(status) { Content = new StringContent(new XDocument(body).ToString(), Encoding.UTF8, "application/xml") };

    public static HttpResponseMessage Error(HttpStatusCode status, string code, string message = "fake error") =>
        Xml(status, new XElement("Error", new XElement("Code", code), new XElement("Message", message)));

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
    {
        var body = req.Content == null ? [] : await req.Content.ReadAsByteArrayAsync(ct);
        var url = req.RequestUri!;
        lock (Log) Log.Add($"{req.Method} {url.PathAndQuery}");
        if (Verify(req, body) is { } bad) return bad;
        if (Fail?.Invoke(req) is { } failed) return failed;
        lock (Buckets) return Answer(req, url, body);
    }

    HttpResponseMessage? Verify(HttpRequestMessage req, byte[] body)
    {
        var auth = req.Headers.TryGetValues("Authorization", out var a) ? a.First() : null;
        if (auth == null) return Error(HttpStatusCode.Forbidden, "AccessDenied", "no Authorization");
        var signedHeaders = auth.Split("SignedHeaders=")[1].Split(',')[0].Split(';');
        var cred = auth.Split("Credential=")[1].Split(',')[0].Split('/');
        if (cred[0] != KeyId) return Error(HttpStatusCode.Forbidden, "InvalidAccessKeyId");
        var headers = new Dictionary<string, string>();
        foreach (var h in signedHeaders)
        {
            if (h == "host") { headers[h] = SigV4.HostOf(req.RequestUri!); continue; }
            var v = req.Headers.TryGetValues(h, out var hv) ? string.Join(",", hv)
                : req.Content != null && req.Content.Headers.TryGetValues(h, out var cv) ? string.Join(",", cv) : null;
            if (v == null) return Error(HttpStatusCode.Forbidden, "SignatureDoesNotMatch", "missing signed header " + h);
            headers[h] = v;
        }
        var payload = headers.GetValueOrDefault("x-amz-content-sha256") ?? "";
        if (payload != SigV4.Sha256Hex(body)) return Error(HttpStatusCode.BadRequest, "XAmzContentSHA256Mismatch");
        var now = DateTimeOffset.ParseExact(headers["x-amz-date"], "yyyyMMdd'T'HHmmss'Z'", null,
            System.Globalization.DateTimeStyles.AssumeUniversal);
        var creds = new AwsCredentials(KeyId, Secret, null, null, "test");
        var sig = SigV4.Compute(req.Method.Method, req.RequestUri!, headers, payload, creds, cred[2], "s3", now, true);
        return auth.EndsWith("Signature=" + sig.Signature, StringComparison.Ordinal) ? null
            : Error(HttpStatusCode.Forbidden, "SignatureDoesNotMatch", sig.CanonicalRequest);
    }

    static Dictionary<string, string> Query(Uri url) =>
        url.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries).Select(p => p.Split('=', 2))
            .ToDictionary(p => Uri.UnescapeDataString(p[0]), p => p.Length > 1 ? Uri.UnescapeDataString(p[1]) : "");

    string Header(HttpRequestMessage req, string name) => req.Headers.TryGetValues(name, out var v) ? v.First() : "";

    HttpResponseMessage Answer(HttpRequestMessage req, Uri url, byte[] body)
    {
        var path = url.AbsolutePath.TrimStart('/');
        var slash = path.IndexOf('/');
        var bucket = Uri.UnescapeDataString(slash < 0 ? path : path[..slash]);
        var key = slash < 0 ? "" : Uri.UnescapeDataString(path[(slash + 1)..]);
        var q = Query(url);
        var m = req.Method.Method;

        if (bucket.Length == 0)
        {
            if (DenyListBuckets) return Error(HttpStatusCode.Forbidden, "AccessDenied", "not allowed");
            return Xml(HttpStatusCode.OK, new XElement("ListAllMyBucketsResult",
                new XElement("Buckets", Buckets.Keys.Order(StringComparer.Ordinal).Select(b => new XElement("Bucket",
                    new XElement("Name", b), new XElement("CreationDate", "2025-01-01T00:00:00.000Z"),
                    Region == null ? null : new XElement("BucketRegion", Region))))));
        }
        if (!Buckets.TryGetValue(bucket, out var objects)) return Error(HttpStatusCode.NotFound, "NoSuchBucket");

        if (key.Length == 0)
        {
            if (m == "HEAD") return new HttpResponseMessage(HttpStatusCode.OK);
            if (m == "POST" && q.ContainsKey("delete"))
            {
                var md5 = req.Content!.Headers.TryGetValues("Content-MD5", out var md) ? md.First() : "";
                if (md5 != Convert.ToBase64String(MD5.HashData(body))) return Error(HttpStatusCode.BadRequest, "InvalidDigest");
                var doc = XDocument.Parse(Encoding.UTF8.GetString(body));
                foreach (var k in doc.Descendants("Key").Select(e => e.Value)) objects.Remove(k);
                return Xml(HttpStatusCode.OK, new XElement("DeleteResult"));
            }
            return List(objects, q);
        }

        if (m == "POST" && q.ContainsKey("uploads"))
        {
            var id = "up" + ++nextUpload;
            Uploads[id] = new Upload(bucket, key, []);
            return Xml(HttpStatusCode.OK, new XElement("InitiateMultipartUploadResult", new XElement("UploadId", id)));
        }
        if (q.TryGetValue("uploadId", out var uploadId))
        {
            if (!Uploads.TryGetValue(uploadId, out var up)) return Error(HttpStatusCode.NotFound, "NoSuchUpload");
            if (m == "DELETE") { Uploads.Remove(uploadId); return new HttpResponseMessage(HttpStatusCode.NoContent); }
            if (m == "PUT")
            {
                var n = int.Parse(q["partNumber"]);
                var source = Header(req, "x-amz-copy-source");
                if (source.Length > 0)
                {
                    var data = Source(source);
                    var range = Header(req, "x-amz-copy-source-range")["bytes=".Length..].Split('-').Select(long.Parse).ToArray();
                    up.Parts[n] = data[(int)range[0]..(int)(range[1] + 1)];
                    return Xml(HttpStatusCode.OK, new XElement("CopyPartResult", new XElement("ETag", $"\"p{n}\"")));
                }
                up.Parts[n] = body;
                var r = new HttpResponseMessage(HttpStatusCode.OK);
                r.Headers.ETag = new System.Net.Http.Headers.EntityTagHeaderValue($"\"p{n}\"");
                return r;
            }
            if (m == "POST")
            {
                var numbers = XDocument.Parse(Encoding.UTF8.GetString(body)).Descendants("PartNumber").Select(e => int.Parse(e.Value)).ToList();
                var all = numbers.SelectMany(n => up.Parts[n]).ToArray();
                Put(bucket, key, all);
                Uploads.Remove(uploadId);
                return Xml(HttpStatusCode.OK, new XElement("CompleteMultipartUploadResult", new XElement("Key", key)));
            }
        }
        if (m == "PUT")
        {
            var source = Header(req, "x-amz-copy-source");
            if (source.Length > 0)
            {
                Put(bucket, key, Source(source));
                return Xml(HttpStatusCode.OK, new XElement("CopyObjectResult", new XElement("ETag", "\"c\"")));
            }
            Put(bucket, key, body);
            return new HttpResponseMessage(HttpStatusCode.OK);
        }
        if (m == "DELETE") { objects.Remove(key); return new HttpResponseMessage(HttpStatusCode.NoContent); }
        if (!objects.TryGetValue(key, out var obj))
            return m == "HEAD" ? new HttpResponseMessage(HttpStatusCode.NotFound) : Error(HttpStatusCode.NotFound, "NoSuchKey");
        var bytes = obj.Data;
        var status = HttpStatusCode.OK;
        var rangeHeader = Header(req, "range");
        if (m == "GET" && rangeHeader.StartsWith("bytes=", StringComparison.Ordinal))
        {
            var r = rangeHeader[6..].Split('-').Select(long.Parse).ToArray();
            bytes = bytes[(int)r[0]..(int)Math.Min(r[1] + 1, bytes.Length)];
            status = HttpStatusCode.PartialContent;
        }
        var resp = new HttpResponseMessage(status) { Content = new ByteArrayContent(m == "HEAD" ? [] : bytes) };
        resp.Content.Headers.ContentLength = m == "HEAD" ? obj.Data.Length : bytes.Length;
        resp.Content.Headers.LastModified = obj.Modified;
        resp.Headers.ETag = new System.Net.Http.Headers.EntityTagHeaderValue("\"e\"");
        return resp;
    }

    byte[] Source(string copySource)
    {
        var s = Uri.UnescapeDataString(copySource.TrimStart('/'));
        var i = s.IndexOf('/');
        return Buckets[s[..i]][s[(i + 1)..]].Data;
    }

    HttpResponseMessage List(SortedDictionary<string, Obj> objects, Dictionary<string, string> q)
    {
        var prefix = q.GetValueOrDefault("prefix") ?? "";
        var delimiter = q.GetValueOrDefault("delimiter");
        var max = q.TryGetValue("max-keys", out var mk) ? int.Parse(mk) : PageSize;
        var after = q.GetValueOrDefault("continuation-token");
        var entries = new List<(string Key, bool Prefix)>();
        foreach (var k in objects.Keys.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)))
        {
            var rest = k[prefix.Length..];
            var d = string.IsNullOrEmpty(delimiter) ? -1 : rest.IndexOf(delimiter, StringComparison.Ordinal);
            var entry = d < 0 ? (k, false) : (prefix + rest[..(d + 1)], true);
            if (!entries.Contains(entry)) entries.Add(entry);
        }
        var start = after == null ? 0 : entries.FindIndex(e => string.CompareOrdinal(e.Key, after) > 0);
        if (start < 0) start = entries.Count;
        var page = entries.Skip(start).Take(max).ToList();
        var more = start + page.Count < entries.Count;
        string Enc(string s) => Uri.EscapeDataString(s).Replace("%2F", "/");
        return Xml(HttpStatusCode.OK, new XElement("ListBucketResult",
            new XElement("EncodingType", "url"),
            new XElement("IsTruncated", more ? "true" : "false"),
            more ? new XElement("NextContinuationToken", page[^1].Key) : null,
            page.Where(e => !e.Prefix).Select(e => new XElement("Contents",
                new XElement("Key", Enc(e.Key)), new XElement("Size", objects[e.Key].Data.Length),
                new XElement("LastModified", "2026-01-02T03:04:05.000Z"), new XElement("ETag", "\"e\""),
                new XElement("StorageClass", "STANDARD"))),
            page.Where(e => e.Prefix).Select(e => new XElement("CommonPrefixes", new XElement("Prefix", Enc(e.Key))))));
    }
}

static class Fakes
{
    public static readonly AwsCredentials Creds = new(FakeS3.KeyId, FakeS3.Secret, null, null, "test");

    public static string TempDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "pc-s3-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    /// <summary>A config read from the given file texts (in a temp folder that is also the home folder).</summary>
    public static (AwsConfig Config, Dictionary<string, string?> Env) Config(string config, string credentials = "",
        Dictionary<string, string?>? extra = null)
    {
        var dir = TempDir();
        File.WriteAllText(Path.Combine(dir, "config"), config);
        File.WriteAllText(Path.Combine(dir, "credentials"), credentials);
        var env = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase)
        {
            ["AWS_CONFIG_FILE"] = Path.Combine(dir, "config"),
            ["AWS_SHARED_CREDENTIALS_FILE"] = Path.Combine(dir, "credentials"),
            ["USERPROFILE"] = dir,
        };
        if (extra != null) foreach (var (k, v) in extra) env[k] = v;
        return (AwsConfig.Load(env), env);
    }

    public static AwsProfile Profile(string name = "p", string? region = "eu-north-1") =>
        new(name, name, ProfileKind.Keys, region, null, false, new Dictionary<string, string>());

    /// <summary>A catalog over a fake S3 with fixed credentials for every profile of the config.</summary>
    public static (S3Catalog Catalog, FakeS3 Fake, string Dir) Catalog(string profiles = "[profile p]\nregion = eu-north-1\naws_access_key_id = x\naws_secret_access_key = y\n")
    {
        var fake = new FakeS3();
        var (cfg, _) = Config(profiles);
        var broker = new CredentialBroker((_, _, _) => Creds, TimeProvider.System);
        var http = new S3Http(new AwsHttp(fake), broker, TimeProvider.System, FakeS3.Url) { Config = () => cfg, RetryDelay = TimeSpan.FromMilliseconds(1) };
        var dir = TempDir();
        var catalog = new S3Catalog(new S3Client(http), new RememberedBuckets(Path.Combine(dir, "s3-buckets.json")), TimeProvider.System, () => cfg);
        return (catalog, fake, dir);
    }
}
