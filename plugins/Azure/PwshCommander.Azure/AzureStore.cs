// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Connections;
using PwshCommander.Azure.Rest;
using PwshCommander.Bridge;

namespace PwshCommander.Azure;

/// <summary>
/// The Az: drive as a content store (plugin API 1.2), registered by <see cref="AzureProvider"/>'s Start: Copy-PcItem,
/// Move-PcItem, jobs, the viewer and folder sizes use it. Paths are provider paths (<c>tenant\subscription\account\
/// container\blob\path</c>). Levels above a container are read-only folders.
/// <list type="bullet">
/// <item>A path that names both a blob and a folder (blob <c>a</c> next to <c>a/x</c>) is the folder for
/// <see cref="Stat"/> and <see cref="Delete"/>, as for <see cref="AzureCatalog.Find"/>; <see cref="OpenRead"/> and
/// <see cref="TryCopyWithin"/> take the blob. Nothing else addresses the blob of such a pair.</item>
/// <item>Uploads: up to 8 MiB one Put Blob, else 8 MiB blocks one after the other and Put Block List after the last;
/// a stop before that commits nothing (an existing blob stays as it was). The local time is not kept.</item>
/// <item>A flat account keeps no empty folder: <see cref="CreateFolder"/> does nothing there (F7 makes a virtual
/// folder through <see cref="NewFolder"/> instead), so a transfer can tell an empty folder that is not kept.</item>
/// <item>Requests run one at a time on the calling thread (tokens are never asked for from pool threads).</item>
/// </list>
/// </summary>
public sealed class AzureStore : IPcContentStore
{
    public const int BlockSize = 8 << 20;
    /// <summary>Put Blob From URL copies blobs up to this size (the service answers only after copying); larger
    /// ones are streamed.</summary>
    public const long MaxCopyFromUrl = 256L << 20;
    const int MaxBlocks = 50_000;

    static readonly Lazy<AzureStore> shared = new(() => new AzureStore(AzureCatalog.Shared, new BlobClient()));

    public static AzureStore Shared => shared.Value;

    readonly AzureCatalog catalog;
    readonly BlobClient blobs;

    public AzureStore(AzureCatalog catalog, BlobClient blobs)
    {
        this.catalog = catalog;
        this.blobs = blobs;
    }

    static AzurePath P(string path) => AzurePath.Parse(path);

    static string Display(AzurePath p) => "Az:\\" + p.ToProviderPath();

    static PcEntry Entry(AzureItem i) =>
        new(i.Name, i.PSIsContainer, i.Length ?? 0, i.LastWriteTime?.ToUniversalTime());

    /// <summary>The tenant id and account of a path at a container or below.</summary>
    (string Tenant, AccountInfo Account) Where(AzurePath p, CancellationToken ct)
    {
        var (t, _, a) = catalog.Resolve(p, ct);
        return (t.Id, a);
    }

    static void RequireBlob(AzurePath p, string what)
    {
        if (p.Level != AzureLevel.Blob)
            throw new NotSupportedException($"{what} works on blobs inside a container, not on {Display(p)}.");
    }

    // ---- reading

    public PcEntry? Stat(string path, CancellationToken ct)
    {
        var p = P(path);
        // An unknown connection fails with a message naming the Windows user: the administrator helper may run as
        // another one, who has none of this user's connections.
        if (p.IsConnection) _ = catalog.Resolve(p, ct);
        return catalog.Find(p, ct) is { } i ? Entry(i) : null;
    }

    /// <summary>
    /// The children, for transfers and folder sizes: a folder holding blobs whose names no Az: path can address
    /// (an empty segment as in <c>dir//x</c>, a <c>dir/sub/</c> placeholder, <c>.</c>, <c>..</c>, <c>\</c>) fails
    /// with an <see cref="IOException"/>, since they could be neither copied nor counted (a move would leave the
    /// source incomplete without saying so). Listings (panel, gci) show the rest with one warning instead.
    /// </summary>
    public IEnumerable<PcEntry> Children(string path, CancellationToken ct)
    {
        var p = P(path);
        return catalog.List(p, ct, skipped: n =>
            throw new IOException($"{n} items in {Display(p)} have names Az: cannot address and cannot be copied")).Select(Entry);
    }

    public Stream OpenRead(string path, CancellationToken ct)
    {
        var p = P(path);
        RequireBlob(p, "Reading");
        var (tenant, acct) = Where(p, ct);
        var props = blobs.GetProperties(acct, tenant, p.Container, p.BlobPath, ct)
                    ?? throw new FileNotFoundException("There is no blob " + Display(p));
        if (props.IsDirectoryMarker) throw new IOException("A folder cannot be read as a file: " + Display(p));
        return new RangeStream(blobs, acct, tenant, p.Container, p.BlobPath, props.Length, ct);
    }

    public long? FolderSize(string path, CancellationToken ct)
    {
        var p = P(path);
        if (p.Level < AzureLevel.Container) return null;
        var (tenant, acct) = Where(p, ct);
        return Flat(acct, tenant, p, ct).Where(b => !b.IsDirectoryMarker).Sum(b => b.Length);
    }

    /// <summary>Every blob under a folder (all levels), directory markers included.</summary>
    IEnumerable<BlobInfo> Flat(AccountInfo acct, string tenant, AzurePath folder, CancellationToken ct) =>
        blobs.ListBlobs(acct, tenant, folder.Container, folder.BlobPrefix, null, null, ct).SelectMany(page => page.Blobs);

    // ---- writing

    public void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct)
    {
        var p = P(path);
        RequireBlob(p, "Writing");
        var (tenant, acct) = Where(p, ct);
        var type = ContentTypes.For(p.BlobPath);
        try
        {
            if (length <= BlockSize)
            {
                ct.ThrowIfCancellationRequested();
                var buffer = new byte[length];
                Fill(source, buffer, (int)length);
                using var body = new ProgressStream(buffer, (int)length, n => progress(n));
                blobs.PutBlob(acct, tenant, p.Container, p.BlobPath, body, length, type, null, ct);
                progress(length);
                return;
            }
            var count = (length + BlockSize - 1) / BlockSize;
            if (count > MaxBlocks) throw new IOException($"{Display(p)}: a blob of more than {MaxBlocks} blocks of 8 MiB (400 GiB) cannot be uploaded.");
            var block = new byte[BlockSize];
            var ids = new List<string>((int)count);
            long done = 0;
            for (var i = 0; i < count; i++)
            {
                ct.ThrowIfCancellationRequested();
                var n = (int)Math.Min(BlockSize, length - done);
                Fill(source, block, n);
                var id = BlockId(i);
                var start = done;
                using (var body = new ProgressStream(block, n, x => progress(start + x)))
                    blobs.PutBlock(acct, tenant, p.Container, p.BlobPath, id, body, n, ct);
                done += n;
                ids.Add(id);
                progress(done);
            }
            // Committed only now: a stop before this leaves an existing blob as it was, and creates no new one.
            ct.ThrowIfCancellationRequested();
            blobs.PutBlockList(acct, tenant, p.Container, p.BlobPath, ids, type, ct);
        }
        finally
        {
            catalog.ForgetUp(p);
        }
    }

    /// <summary>Block ids of one length (Azure requires that within a blob): the index's 4 bytes in Base64.</summary>
    internal static string BlockId(int i) => Convert.ToBase64String(BitConverter.GetBytes(i));

    static void Fill(Stream source, byte[] buffer, int count)
    {
        var read = source.ReadAtLeast(buffer.AsSpan(0, count), count, throwOnEndOfStream: false);
        if (read < count) throw new IOException("The source ended before its stated length.");
    }

    public void CreateFolder(string path, CancellationToken ct) => NewFolder(path, keepVirtual: false, ct);

    /// <summary>A folder: a container at an account, a directory on a hierarchical-namespace account, else (flat
    /// account) a virtual folder when <paramref name="keepVirtual"/> (F7), nothing otherwise.</summary>
    public void NewFolder(string path, bool keepVirtual, CancellationToken ct)
    {
        var p = P(path);
        if (p.Level < AzureLevel.Container)
            throw new NotSupportedException("Tenants, subscriptions and storage accounts cannot be created here");
        if (p.IsConnectionRoot) return;
        var (tenant, acct) = Where(p, ct);
        try
        {
            if (p.Level == AzureLevel.Container)
            {
                try { blobs.CreateContainer(acct, tenant, p.Container, ct); }
                catch (AzureRequestException e) when (e.Status == 409 && e.Code == "ContainerAlreadyExists") { }
                return;
            }
            if (catalog.IsHierarchical(p, acct, tenant, ct))
            {
                // An existing directory stays as it is; a blob of that name is never replaced by a directory.
                if (blobs.GetProperties(acct, tenant, p.Container, p.BlobPath, ct) is { } there)
                {
                    if (there.IsDirectoryMarker) return;
                    throw new IOException("A file of that name exists: " + Display(p));
                }
                using var empty = new MemoryStream([]);
                blobs.PutBlob(acct, tenant, p.Container, p.BlobPath, empty, 0, "application/octet-stream",
                    new Dictionary<string, string> { ["hdi_isfolder"] = "true" }, ct);
            }
            else if (keepVirtual) catalog.AddVirtualFolder(p);
        }
        finally
        {
            catalog.ForgetUp(p);
        }
    }

    public void Delete(string path, bool recurse, CancellationToken ct)
    {
        var p = P(path);
        if (p.Level < AzureLevel.Container)
            throw new NotSupportedException("Tenants, subscriptions and storage accounts cannot be deleted here");
        // The folder of a connection to one container is not the container: deleting that is never meant.
        if (p.IsConnectionRoot) throw new NotSupportedException($"The container of the connection {p.Tenant} is not deleted through it");
        var (tenant, acct) = Where(p, ct);
        try
        {
            if (p.Level == AzureLevel.Container)
            {
                if (!recurse && AnyBlob(acct, tenant, p.Container, "", ct))
                    throw new IOException("The folder is not empty: " + Display(p));
                blobs.DeleteContainer(acct, tenant, p.Container, ct);
                return;
            }
            var below = Flat(acct, tenant, p, ct).ToList();
            if (below.Count > 0)
            {
                if (!recurse) throw new IOException("The folder is not empty: " + Display(p));
                // Files deepest first, then the directories of a hierarchical namespace bottom-up (Azure refuses a
                // directory that still has something in it).
                foreach (var b in below.Where(b => !b.IsDirectoryMarker).OrderByDescending(b => Depth(b.Name)).ThenByDescending(b => b.Name, StringComparer.Ordinal))
                    DeleteBlob(acct, tenant, p.Container, b.Name, ct);
                foreach (var b in below.Where(b => b.IsDirectoryMarker).OrderByDescending(b => Depth(b.Name)).ThenByDescending(b => b.Name, StringComparer.Ordinal))
                    DeleteBlob(acct, tenant, p.Container, b.Name, ct);
                // The folder's own directory (a blob of the same name stays).
                if (blobs.GetProperties(acct, tenant, p.Container, p.BlobPath, ct) is { IsDirectoryMarker: true })
                    DeleteBlob(acct, tenant, p.Container, p.BlobPath, ct);
            }
            // A blob (the caller names a file), an empty directory, or nothing (a flat folder goes with its last
            // blob). A caller removing a folder it emptied asks only while Stat still reports a folder (StoreTransfer),
            // so a blob of the folder's name that was never copied is not deleted.
            else DeleteBlob(acct, tenant, p.Container, p.BlobPath, ct);
        }
        finally
        {
            catalog.RemoveVirtualFolders(p);
            catalog.ForgetUp(p);
        }
    }

    static int Depth(string name) => name.Count(c => c == '/');

    /// <summary>Whether any blob lies under the prefix. Azure may answer a page with no blobs and a NextMarker, so
    /// pages are read (one result each) until a blob shows or no marker is left.</summary>
    bool AnyBlob(AccountInfo acct, string tenant, string container, string prefix, CancellationToken ct) =>
        blobs.ListBlobs(acct, tenant, container, prefix, null, null, ct, maxResults: 1).Any(page => page.Blobs.Count > 0);

    void DeleteBlob(AccountInfo acct, string tenant, string container, string blob, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        try { blobs.DeleteBlob(acct, tenant, container, blob, ct); }
        catch (AzureRequestException e) when (e.Status == 404) { }
    }

    // ---- copies inside Azure

    /// <summary>
    /// A blob copied by Azure itself (Put Blob From URL), when the service may read the source
    /// (<see cref="ServiceCanCopy"/>) and the blob is at most <see cref="MaxCopyFromUrl"/>; else false and the caller
    /// streams the bytes. Two paths of one blob (through two connections, or a connection and a tenant) are refused:
    /// a move would delete the blob after "copying" it onto itself. A path that is no blob (a folder)
    /// is always false: the caller copies its files one by one.
    /// </summary>
    public bool TryCopyWithin(string source, string destination, CancellationToken ct)
    {
        var s = P(source);
        var d = P(destination);
        if (s.Level != AzureLevel.Blob || d.Level != AzureLevel.Blob) return false;
        var (st, sa) = Where(s, ct);
        var (dt, da) = Where(d, ct);
        var from = BlobClient.BlobUrl(sa, s.Container, s.BlobPath);
        if (SameBlob(from, BlobClient.BlobUrl(da, d.Container, d.BlobPath)) || SameThroughOtherHost(s, st, sa, d, dt, da, ct))
            throw new IOException($"Source and destination are the same blob: {Display(s)} and {Display(d)}");
        if (!ServiceCanCopy(st, sa, dt, da)) return false;
        var props = blobs.GetProperties(sa, st, s.Container, s.BlobPath, ct);
        if (props is not { IsDirectoryMarker: false } || props.Length > MaxCopyFromUrl) return false;
        try { blobs.CopyFromUrl(da, dt, d.Container, d.BlobPath, from, st, ct, props.Length, sa.Credential); }
        catch (AzureRequestException e) when (e.Status is >= 400 and < 500 && (sa.Connection ?? da.Connection) != null)
        {
            // The service may not read the source this way (a firewall, a SAS limited to an address): stream it. What
            // the destination refuses fails again there, with its own message.
            return false;
        }
        finally { catalog.ForgetUp(d); }
        return true;
    }

    /// <summary>Whether Put Blob From URL can read the source: with the token of the one tenant, or for a connection
    /// with its SAS or anonymously. An account key cannot be lent to the service, and nothing reaches an address on
    /// this PC. A SAS or token goes to Azure's own hosts only.</summary>
    static bool ServiceCanCopy(string sourceTenant, AccountInfo source, string targetTenant, AccountInfo target)
    {
        if (source.Connection == null && target.Connection == null)
            return string.Equals(sourceTenant, targetTenant, StringComparison.OrdinalIgnoreCase);
        if (!AzureConnection.IsAzureStorage(source.BlobEndpoint) || !AzureConnection.IsAzureStorage(target.BlobEndpoint)) return false;
        return source.Credential switch
        {
            SasCredential or AnonymousCredential => true,
            null => target.Credential != null || string.Equals(sourceTenant, targetTenant, StringComparison.OrdinalIgnoreCase),
            _ => false,
        };
    }

    /// <summary>One blob reached through two hosts, as a connection can name an account by a custom domain or a
    /// private link: the same container and name, and the same ETag, time and size. When that cannot be read the copy
    /// fails instead of taking the risk.</summary>
    bool SameThroughOtherHost(AzurePath s, string st, AccountInfo sa, AzurePath d, string dt, AccountInfo da, CancellationToken ct)
    {
        if ((sa.Connection ?? da.Connection) == null || s.Container != d.Container || s.BlobPath != d.BlobPath) return false;
        if (blobs.GetProperties(da, dt, d.Container, d.BlobPath, ct) is not { ETag.Length: > 0 } there) return false;
        return blobs.GetProperties(sa, st, s.Container, s.BlobPath, ct) is { } here &&
               here.ETag == there.ETag && here.LastModifiedUtc == there.LastModifiedUtc && here.Length == there.Length;
    }

    /// <summary>One blob behind two URLs: the host without case, <c>localhost</c> as <c>127.0.0.1</c>.</summary>
    static bool SameBlob(Uri a, Uri b)
    {
        static string Place(Uri u) => Endpoints.IsLoopback(u) ? "loopback" : u.Host.ToLowerInvariant();
        return Place(a) == Place(b) && a.Port == b.Port && string.Equals(a.AbsolutePath, b.AbsolutePath, StringComparison.Ordinal);
    }

    /// <summary>What <see cref="Copy"/> copied from the source: blob names (files) and HNS directory blobs.</summary>
    internal sealed record Copied(List<string> Files, List<string> Directories);

    /// <summary>Copies a blob or a folder inside Azure (the provider's Copy-Item, Move-Item and Rename-Item):
    /// <see cref="TryCopyWithin"/>, else each blob streamed through this process. Returns the source blobs copied,
    /// so a move deletes exactly those.</summary>
    internal Copied Copy(AzurePath s, AzurePath d, bool recurse, CancellationToken ct)
    {
        RequireBlob(s, "Copying");
        RequireBlob(d, "Copying");
        var copied = new Copied([], []);
        var item = catalog.Find(s, ct) ?? throw new FileNotFoundException("There is no item " + Display(s));
        if (!item.PSIsContainer)
        {
            if (!TryCopyWithin(s.ToProviderPath(), d.ToProviderPath(), ct)) StreamCopy(s, d, ct);
            copied.Files.Add(s.BlobPath);
            return copied;
        }
        NewFolder(d.ToProviderPath(), keepVirtual: true, ct);
        var (st, sa) = Where(s, ct);
        if (blobs.GetProperties(sa, st, s.Container, s.BlobPath, ct) is { IsDirectoryMarker: true }) copied.Directories.Add(s.BlobPath);
        if (!recurse) return copied;
        foreach (var b in Flat(sa, st, s, ct).ToList())
        {
            var rel = b.Name[s.BlobPrefix.Length..];
            var target = d with { BlobPath = d.BlobPrefix + rel };
            if (b.IsDirectoryMarker)
            {
                NewFolder(target.ToProviderPath(), keepVirtual: false, ct);
                copied.Directories.Add(b.Name);
            }
            else
            {
                var from = s with { BlobPath = b.Name };
                if (!TryCopyWithin(from.ToProviderPath(), target.ToProviderPath(), ct)) StreamCopy(from, target, ct);
                copied.Files.Add(b.Name);
            }
        }
        return copied;
    }

    /// <summary>
    /// The second half of a move inside Az: deletes exactly the blobs <see cref="Copy"/> copied, then their HNS
    /// directories bottom-up when nothing is left in them (a blob added meanwhile stays, with its folders).
    /// </summary>
    internal void DeleteCopied(AzurePath s, Copied copied, CancellationToken ct)
    {
        var (tenant, acct) = Where(s, ct);
        try
        {
            foreach (var name in copied.Files.OrderByDescending(Depth).ThenByDescending(n => n, StringComparer.Ordinal))
                DeleteBlob(acct, tenant, s.Container, name, ct);
            foreach (var name in copied.Directories.OrderByDescending(Depth).ThenByDescending(n => n, StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();
                var dir = s with { BlobPath = name };
                if (AnyBlob(acct, tenant, s.Container, dir.BlobPrefix, ct)) continue;
                DeleteBlob(acct, tenant, s.Container, name, ct);
            }
        }
        finally
        {
            catalog.RemoveVirtualFolders(s);
            catalog.ForgetUp(s);
        }
    }

    void StreamCopy(AzurePath s, AzurePath d, CancellationToken ct)
    {
        using var input = OpenRead(s.ToProviderPath(), ct);
        Write(d.ToProviderPath(), input, input.Length, null, _ => { }, ct);
    }

    /// <summary>A read-only stream over a blob that fetches 8 MiB ranges as it is read, each retried once when the
    /// connection drops.</summary>
    sealed class RangeStream(BlobClient blobs, AccountInfo acct, string tenant, string container, string blob, long length, CancellationToken ct) : Stream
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
            if (to < 0) throw new IOException("Cannot seek before the start of the blob.");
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
                            rangeEnd = Math.Min(position + BlockSize, length);
                            retried = false;
                        }
                        current = blobs.OpenRange(acct, tenant, container, blob, position, rangeEnd - position, ct);
                    }
                    var want = (int)Math.Min(buffer.Length, rangeEnd - position);
                    var n = current.Read(buffer[..want]);
                    if (n == 0) throw new IOException("The blob's data ended early.");
                    position += n;
                    if (position >= rangeEnd) Close(ref current);
                    return n;
                }
                catch (Exception e) when (!retried && Dropped(e))
                {
                    // The rest of this range again, once.
                    retried = true;
                    Close(ref current);
                }
            }
        }

        /// <summary>A dropped connection, or a read that got no data for <see cref="BlobClient.ReadIdleTimeout"/>.</summary>
        static bool Dropped(Exception e) =>
            e is IOException or HttpRequestException || e is AzureRequestException { Status: 0, Code: "ConnectionFailed" or "Timeout" };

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

    /// <summary>A block's bytes that report how far they were read (sent), also again for a retry.</summary>
    sealed class ProgressStream(byte[] buffer, int count, Action<long> report) : MemoryStream(buffer, 0, count, writable: false)
    {
        public override int Read(byte[] b, int offset, int n) => Report(base.Read(b, offset, n));
        public override int Read(Span<byte> b) => Report(base.Read(b));
        public override Task<int> ReadAsync(byte[] b, int offset, int n, CancellationToken ct) => Task.FromResult(Read(b, offset, n));
        public override ValueTask<int> ReadAsync(Memory<byte> b, CancellationToken ct = default) => new(Read(b.Span));

        int Report(int n)
        {
            if (n > 0) report(Position);
            return n;
        }
    }
}

/// <summary>The content type a blob gets from its name's extension (application/octet-stream otherwise).</summary>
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
