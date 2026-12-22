// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Bridge;
using PwshCommander.S3.Config;
using PwshCommander.S3.Rest;

namespace PwshCommander.S3;

/// <summary>
/// The S3: drive as a content store (plugin API 1.2), registered by <see cref="S3Provider"/>'s Start: Copy-PcItem,
/// Move-PcItem, jobs, the viewer and folder sizes use it. Paths are provider paths (<c>profile\bucket\key\…</c>);
/// profiles and buckets are read-only folders.
/// <list type="bullet">
/// <item>Uploads: up to 8 MiB one PutObject, else a multipart upload with parts of
/// <see cref="PartSize"/>, each signed with its SHA-256; an upload that fails or is stopped is aborted, so no part is
/// left behind (and billed), and an existing object stays as it was.</item>
/// <item>Folders are prefixes; <see cref="CreateFolder"/> writes a <c>folder/</c> marker object (as the S3 console
/// does), so an empty folder is kept.</item>
/// <item>Copies inside one profile are done by S3 (CopyObject up to 5 GiB, else UploadPartCopy); between profiles
/// the bytes pass through this process.</item>
/// </list>
/// </summary>
public sealed class S3Store : IPcContentStore
{
    public const int SmallObject = 8 << 20;
    const long MinPart = 8L << 20;
    const int MaxParts = 10_000;
    public const long MaxObject = 5L << 40;
    public const long MaxCopyObject = 5L << 30;
    const long CopyPart = 512L << 20;
    /// <summary>Folder sizes stop counting past this many objects (null: unknown).</summary>
    public const int MaxSizeObjects = 100_000;

    static readonly Lazy<S3Store> shared = new(() => new S3Store(S3Catalog.Shared));

    public static S3Store Shared => shared.Value;

    readonly S3Catalog catalog;

    public S3Store(S3Catalog catalog) => this.catalog = catalog;

    S3Client Client => catalog.Client;

    static S3Path P(string path) => S3Path.Parse(path);

    static PcEntry Entry(S3Item i) => new(i.Name, i.PSIsContainer, i.Length ?? 0, i.LastWriteTime?.ToUniversalTime());

    /// <summary>The part size for an object: 8 MiB, more (whole MiB) when 10 000 parts of 8 MiB are not enough.</summary>
    public static long PartSize(long length)
    {
        var size = Math.Max(MinPart, (length + MaxParts - 1) / MaxParts);
        const long mib = 1 << 20;
        return (size + mib - 1) / mib * mib;
    }

    AwsProfile Profile(S3Path p) => catalog.Profile(p.Profile);

    static void RequireKey(S3Path p, string what)
    {
        if (p.Level != S3Level.Key)
            throw new NotSupportedException($"{what} works on objects inside a bucket, not on {p.Display}.");
    }

    // ---- reading

    public PcEntry? Stat(string path, CancellationToken ct) => catalog.Find(P(path), ct) is { } i ? Entry(i) : null;

    /// <summary>The children, for transfers and folder sizes: a folder holding objects whose names no S3: path can
    /// address fails with an <see cref="IOException"/>, since they could be neither copied nor counted.</summary>
    public IEnumerable<PcEntry> Children(string path, CancellationToken ct)
    {
        var p = P(path);
        return catalog.List(p, ct, skipped: n =>
            throw new IOException($"{n} objects in {p.Display} have names S3: cannot address and cannot be copied")).Select(Entry);
    }

    public Stream OpenRead(string path, CancellationToken ct)
    {
        var p = P(path);
        RequireKey(p, "Reading");
        var profile = Profile(p);
        var head = Client.HeadObject(profile, p.Bucket, p.Key, ct) ?? throw new FileNotFoundException("There is no object " + p.Display);
        return new RangeStream(Client, profile, p.Bucket, p.Key, head.Size, ct);
    }

    public long? FolderSize(string path, CancellationToken ct)
    {
        var p = P(path);
        if (p.Level < S3Level.Bucket) return null;
        long total = 0;
        var count = 0;
        foreach (var o in Flat(Profile(p), p.Bucket, p.KeyPrefix, ct))
        {
            if (++count > MaxSizeObjects) return null;
            total += o.Size;
        }
        return total;
    }

    /// <summary>Every object under a prefix (all levels), markers included.</summary>
    IEnumerable<ObjectInfo> Flat(AwsProfile profile, string bucket, string prefix, CancellationToken ct) =>
        Client.ListObjects(profile, bucket, prefix, null, ct).SelectMany(page => page.Objects);

    // ---- writing

    public void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct)
    {
        var p = P(path);
        RequireKey(p, "Writing");
        try { WriteKey(Profile(p), p.Bucket, p.Key, source, length, progress, ct); }
        finally { catalog.ForgetUp(p); }
    }

    void WriteKey(AwsProfile profile, string bucket, string key, Stream source, long length, Action<long> progress, CancellationToken ct)
    {
        var type = ContentTypes.For(key);
        if (length > MaxObject) throw new IOException($"s3://{bucket}/{key}: an object larger than 5 TiB cannot be uploaded.");
        if (length <= SmallObject)
        {
            ct.ThrowIfCancellationRequested();
            var buffer = new byte[length];
            Fill(source, buffer, (int)length);
            Client.Put(profile, bucket, key, buffer, (int)length, type, n => progress(n), ct);
            progress(length);
            return;
        }
        var partSize = PartSize(length);
        var part = new byte[partSize];
        var uploadId = Client.CreateMultipart(profile, bucket, key, type, ct);
        var completed = false;
        try
        {
            var etags = new List<string>();
            long done = 0;
            for (var number = 1; done < length; number++)
            {
                ct.ThrowIfCancellationRequested();
                var n = (int)Math.Min(partSize, length - done);
                Fill(source, part, n);
                var start = done;
                etags.Add(Client.UploadPart(profile, bucket, key, uploadId, number, part, n, x => progress(start + x), ct));
                done += n;
                progress(done);
            }
            // Committed only now: a stop before this leaves an existing object as it was.
            ct.ThrowIfCancellationRequested();
            Client.CompleteMultipart(profile, bucket, key, uploadId, etags, ct);
            completed = true;
        }
        finally
        {
            if (!completed) Client.AbortMultipart(profile, bucket, key, uploadId);
        }
    }

    static void Fill(Stream source, byte[] buffer, int count)
    {
        var read = source.ReadAtLeast(buffer.AsSpan(0, count), count, throwOnEndOfStream: false);
        if (read < count) throw new IOException("The source ended before its stated length.");
    }

    /// <summary>A <c>folder/</c> marker object. At a bucket that exists, nothing; profiles and new buckets cannot be
    /// created here.</summary>
    public void CreateFolder(string path, CancellationToken ct)
    {
        var p = P(path);
        if (p.Level == S3Level.Bucket && catalog.Find(p, ct) != null) return;
        if (p.Level != S3Level.Key) throw new NotSupportedException("Profiles and buckets cannot be created here: create the bucket in the AWS console or with aws s3 mb");
        try { PutMarker(Profile(p), p.Bucket, p.Key, ct); }
        finally { catalog.ForgetUp(p); }
    }

    void PutMarker(AwsProfile profile, string bucket, string key, CancellationToken ct)
    {
        if (Client.HeadObject(profile, bucket, key + "/", ct) != null) return;
        Client.Put(profile, bucket, key + "/", [], 0, "application/x-directory", null, ct);
    }

    public void Delete(string path, bool recurse, CancellationToken ct)
    {
        var p = P(path);
        if (p.Level != S3Level.Key) throw new NotSupportedException("Profiles and buckets cannot be deleted here");
        var profile = Profile(p);
        try
        {
            var below = Flat(profile, p.Bucket, p.KeyPrefix, ct).Select(o => o.Key).ToList();
            if (below.Count > 0)
            {
                // The folder's own marker does not make it non-empty.
                if (!recurse && below.Any(k => k != p.KeyPrefix)) throw new IOException("The folder is not empty: " + p.Display);
                DeleteKeys(profile, p.Bucket, below, ct);
            }
            // An object (the caller names a file), or nothing (a folder goes with its last object). A caller removing a
            // folder it emptied asks only while Stat still reports a folder (StoreTransfer), so an object of the
            // folder's name that was never copied is not deleted.
            else Client.DeleteObject(profile, p.Bucket, p.Key, ct);
        }
        finally
        {
            catalog.ForgetUp(p);
        }
    }

    void DeleteKeys(AwsProfile profile, string bucket, IEnumerable<string> keys, CancellationToken ct)
    {
        foreach (var batch in keys.Chunk(S3Client.MaxDeleteBatch))
        {
            ct.ThrowIfCancellationRequested();
            Client.DeleteObjects(profile, bucket, batch, ct);
        }
    }

    // ---- copies inside S3

    /// <summary>An object copied by S3 itself when both paths are objects of one profile; else false and the caller
    /// streams the bytes.</summary>
    public bool TryCopyWithin(string source, string destination, CancellationToken ct)
    {
        var s = P(source);
        var d = P(destination);
        if (s.Level != S3Level.Key || d.Level != S3Level.Key) return false;
        var sp = Profile(s);
        var dp = Profile(d);
        if (sp.Name != dp.Name) return false;
        var head = Client.HeadObject(sp, s.Bucket, s.Key, ct);
        if (head == null) return false;
        try { CopyKey(sp, s.Bucket, s.Key, d.Bucket, d.Key, head.Size, ct); }
        finally { catalog.ForgetUp(d); }
        return true;
    }

    void CopyKey(AwsProfile profile, string srcBucket, string srcKey, string dstBucket, string dstKey, long length, CancellationToken ct)
    {
        if (length <= MaxCopyObject)
        {
            Client.CopyObject(profile, srcBucket, srcKey, dstBucket, dstKey, length, ct);
            return;
        }
        var uploadId = Client.CreateMultipart(profile, dstBucket, dstKey, ContentTypes.For(dstKey), ct);
        var completed = false;
        try
        {
            var etags = new List<string>();
            var number = 1;
            for (long from = 0; from < length; from += CopyPart, number++)
            {
                ct.ThrowIfCancellationRequested();
                var to = Math.Min(from + CopyPart, length) - 1;
                etags.Add(Client.UploadPartCopy(profile, srcBucket, srcKey, dstBucket, dstKey, uploadId, number, from, to, ct));
            }
            Client.CompleteMultipart(profile, dstBucket, dstKey, uploadId, etags, ct);
            completed = true;
        }
        finally
        {
            if (!completed) Client.AbortMultipart(profile, dstBucket, dstKey, uploadId);
        }
    }

    /// <summary>The source keys <see cref="Copy"/> copied, so a move deletes exactly those.</summary>
    internal sealed record Copied(AwsProfile Profile, string Bucket, List<string> Keys);

    /// <summary>Copies an object or a folder inside S3 (the provider's Copy-Item, Move-Item and Rename-Item): by S3
    /// within a profile, else streamed. Markers are copied as markers.</summary>
    internal Copied Copy(S3Path s, S3Path d, bool recurse, CancellationToken ct)
    {
        RequireKey(s, "Copying");
        RequireKey(d, "Copying");
        var sp = Profile(s);
        var dp = Profile(d);
        var copied = new Copied(sp, s.Bucket, []);
        try
        {
            var item = catalog.Find(s, ct) ?? throw new FileNotFoundException("There is no item " + s.Display);
            if (!item.PSIsContainer)
            {
                CopyOne(sp, s.Bucket, s.Key, dp, d.Bucket, d.Key, ct);
                copied.Keys.Add(s.Key);
                return copied;
            }
            PutMarker(dp, d.Bucket, d.Key, ct);
            if (!recurse) return copied;
            foreach (var o in Flat(sp, s.Bucket, s.KeyPrefix, ct).ToList())
            {
                ct.ThrowIfCancellationRequested();
                var target = d.KeyPrefix + o.Key[s.KeyPrefix.Length..];
                if (o.Key.EndsWith('/') && o.Size == 0)
                {
                    if (o.Key != s.KeyPrefix) PutMarker(dp, d.Bucket, target.TrimEnd('/'), ct);
                }
                else CopyOne(sp, s.Bucket, o.Key, dp, d.Bucket, target, ct);
                copied.Keys.Add(o.Key);
            }
            return copied;
        }
        finally
        {
            catalog.ForgetUp(d);
        }
    }

    void CopyOne(AwsProfile sp, string sb, string sk, AwsProfile dp, string db, string dk, CancellationToken ct)
    {
        var head = Client.HeadObject(sp, sb, sk, ct) ?? throw new FileNotFoundException($"There is no object s3://{sb}/{sk}");
        if (sp.Name == dp.Name)
        {
            CopyKey(sp, sb, sk, db, dk, head.Size, ct);
            return;
        }
        using var input = new RangeStream(Client, sp, sb, sk, head.Size, ct);
        WriteKey(dp, db, dk, input, head.Size, _ => { }, ct);
    }

    /// <summary>The second half of a move inside S3: deletes exactly the keys <see cref="Copy"/> copied.</summary>
    internal void DeleteCopied(S3Path s, Copied copied, CancellationToken ct)
    {
        try { DeleteKeys(copied.Profile, copied.Bucket, copied.Keys, ct); }
        finally { catalog.ForgetUp(s); }
    }

    /// <summary>A read-only stream over an object that fetches 8 MiB ranges as it is read, each retried once when the
    /// connection drops; credentials are taken for each range, so a long download outlives them.</summary>
    internal sealed class RangeStream(S3Client client, AwsProfile profile, string bucket, string key, long length, CancellationToken ct) : Stream
    {
        Stream? current;
        long position;
        long rangeEnd;
        bool retried;

        public override bool CanRead => true;
        // Seeking only moves where the next range starts: the viewer's hex mode (#164) reads at any offset.
        public override bool CanSeek => true;
        public override bool CanWrite => false;
        public override long Length => length;
        public override long Position { get => position; set => Seek(value, SeekOrigin.Begin); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin)
        {
            var to = origin switch { SeekOrigin.Current => position + offset, SeekOrigin.End => length + offset, _ => offset };
            if (to < 0) throw new IOException("Cannot seek before the start of the object.");
            if (to != position)
            {
                Close(ref current);
                position = to;
                rangeEnd = to;
            }
            return position;
        }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));

        public override int Read(Span<byte> buffer)
        {
            if (buffer.Length == 0 || position >= length) return 0;
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    if (current == null)
                    {
                        if (position >= rangeEnd)
                        {
                            rangeEnd = Math.Min(position + SmallObject, length);
                            retried = false;
                        }
                        current = client.OpenRange(profile, bucket, key, position, rangeEnd - position, ct);
                    }
                    var want = (int)Math.Min(buffer.Length, rangeEnd - position);
                    var n = current.Read(buffer[..want]);
                    if (n == 0) throw new IOException("The object's data ended early.");
                    position += n;
                    if (position >= rangeEnd) Close(ref current);
                    return n;
                }
                catch (Exception e) when (!retried && Dropped(e))
                {
                    retried = true;
                    Close(ref current);
                }
            }
        }

        static bool Dropped(Exception e) =>
            e is IOException or HttpRequestException || e is S3Exception { Status: 0, Code: "ConnectionFailed" or "Timeout" };

        static void Close(ref Stream? s)
        {
            s?.Dispose();
            s = null;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) Close(ref current);
            base.Dispose(disposing);
        }
    }
}

/// <summary>The content type an object gets from its name's extension (application/octet-stream otherwise).</summary>
static class ContentTypes
{
    static readonly Dictionary<string, string> Map = new(StringComparer.OrdinalIgnoreCase)
    {
        [".txt"] = "text/plain", [".log"] = "text/plain", [".md"] = "text/markdown", [".csv"] = "text/csv",
        [".htm"] = "text/html", [".html"] = "text/html", [".css"] = "text/css", [".js"] = "text/javascript",
        [".mjs"] = "text/javascript", [".json"] = "application/json", [".xml"] = "application/xml",
        [".svg"] = "image/svg+xml", [".png"] = "image/png", [".jpg"] = "image/jpeg", [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif", [".webp"] = "image/webp", [".ico"] = "image/x-icon", [".pdf"] = "application/pdf",
        [".zip"] = "application/zip", [".gz"] = "application/gzip", [".mp4"] = "video/mp4", [".webm"] = "video/webm",
        [".mp3"] = "audio/mpeg", [".wav"] = "audio/wav", [".wasm"] = "application/wasm",
    };

    public static string For(string name) => Map.TryGetValue(Path.GetExtension(name), out var t) ? t : "application/octet-stream";
}
