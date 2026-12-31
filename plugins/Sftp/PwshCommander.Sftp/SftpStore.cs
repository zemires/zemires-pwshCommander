// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Bridge;

namespace PwshCommander.Sftp;

/// <summary>
/// The SFTP: drive as a content store (plugin API 1.2): the viewer, folder sizes and copies to disk read through it.
/// Nothing is changed on a host yet (#246). Paths are provider paths (<c>host\var\log</c>).
/// </summary>
public sealed class SftpStore(SftpCatalog catalog) : IPcContentStore
{
    static readonly Lazy<SftpStore> shared = new(() => new SftpStore(SftpCatalog.Shared));

    public static SftpStore Shared => shared.Value;

    public const string ReadOnlyMessage = "The SFTP: drive is read-only for now: files can be viewed and copied from it, not changed on the host.";

    static PcEntry Entry(SftpItem i) => new(i.Name, i.PSIsContainer, i.Length ?? 0, i.LastWriteTime?.ToUniversalTime());

    public PcEntry? Stat(string path, CancellationToken ct) => catalog.Find(SftpPath.Parse(path), ct) is { } i ? Entry(i) : null;

    /// <summary>The children, for transfers. What could not be copied whole fails instead of being left out: names no path
    /// can address, links to folders (which may lead back up, without end), devices.</summary>
    public IEnumerable<PcEntry> Children(string path, CancellationToken ct)
    {
        var p = SftpPath.Parse(path);
        var items = catalog.List(p, ct, n => throw new IOException($"{n} items in {p.Display} have names SFTP: cannot address and cannot be copied"));
        if (items.FirstOrDefault(i => i.IsLink == true && i.PSIsContainer) is { } link)
            throw new IOException($"{p.Child(link.Name).Display} is a link to a folder: folders holding one cannot be copied yet");
        if (items.FirstOrDefault(i => i.Kind == nameof(RemoteKind.Other)) is { } other)
            throw new IOException($"{p.Child(other.Name).Display} is a device, a FIFO or a socket and cannot be copied");
        return items.Select(Entry);
    }

    public Stream OpenRead(string path, CancellationToken ct) => catalog.OpenRead(SftpPath.Parse(path), ct);

    public long? FolderSize(string path, CancellationToken ct) =>
        SftpPath.Parse(path) is { IsRoot: false } p ? catalog.FolderSize(p, ct) : throw new NotSupportedException("The size of all hosts together is not counted");

    public bool TryCopyWithin(string source, string destination, CancellationToken ct) => false;

    public void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct) =>
        throw new NotSupportedException(ReadOnlyMessage);

    public void CreateFolder(string path, CancellationToken ct) => throw new NotSupportedException(ReadOnlyMessage);

    public void Delete(string path, bool recurse, CancellationToken ct) => throw new NotSupportedException(ReadOnlyMessage);
}
