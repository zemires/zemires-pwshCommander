// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Bridge;

namespace PwshCommander.Sftp;

/// <summary>
/// The SFTP: drive as a content store (plugin API 1.2, moves 1.22): Copy-PcItem, Move-PcItem, jobs, the viewer, folder
/// sizes, and the provider's own changes. Paths are provider paths (<c>host\var\log</c>).
/// <list type="bullet">
/// <item>A file is written next to its place as <c>&lt;name&gt;.pcpart-…</c> and renamed over it once complete, so a copy
/// that fails or is stopped leaves an existing file as it was, and no part. A file that is replaced keeps its permissions;
/// a link stays, and its target is replaced.</item>
/// <item>Within a host, moves are renames, and copies are made by the server when it offers <c>copy-data</c>.</item>
/// <item>Deleting never follows a link: the link goes, its target stays.</item>
/// </list>
/// </summary>
public sealed class SftpStore(SftpCatalog catalog) : IPcContentStore
{
    static readonly Lazy<SftpStore> shared = new(() => new SftpStore(SftpCatalog.Shared));
    static readonly TimeSpan CleanupLimit = TimeSpan.FromSeconds(15);

    public static SftpStore Shared => shared.Value;

    static PcEntry Entry(SftpItem i) => new(i.Name, i.PSIsContainer, i.Length ?? 0, i.LastWriteTime?.ToUniversalTime());

    /// <summary>A path below a host's root folder; hosts themselves are neither made, replaced nor removed.</summary>
    static SftpPath Below(string path) =>
        SftpPath.Parse(path) is { IsRoot: false, IsHost: false } p ? p : throw new NotSupportedException("Files and folders are on a host: open one first. Add-SftpHost adds a host, Remove-SftpHost forgets it.");

    // ---- reading

    /// <summary>Always the server's word: whether a file is replaced unasked, and what the question shows, depends on it.</summary>
    public PcEntry? Stat(string path, CancellationToken ct) => catalog.Find(SftpPath.Parse(path), ct, now: true) is { } i ? Entry(i) : null;

    /// <summary>The children, for transfers. What could not be copied whole fails instead of being left out: names no path
    /// can address, links to folders (which may lead back up, without end), devices.</summary>
    public IEnumerable<PcEntry> Children(string path, CancellationToken ct) => Copyable(SftpPath.Parse(path), ct).Select(Entry);

    IReadOnlyList<SftpItem> Copyable(SftpPath p, CancellationToken ct)
    {
        var items = catalog.List(p, ct, n => throw new IOException($"{n} items in {p.Display} have names SFTP: cannot address and cannot be copied"));
        if (items.FirstOrDefault(i => i.IsLink == true && i.PSIsContainer) is { } link)
            throw new IOException($"{p.Child(link.Name).Display} is a link to a folder: folders holding one cannot be copied yet");
        if (items.FirstOrDefault(i => i.Kind == nameof(RemoteKind.Other)) is { } other)
            throw new IOException($"{p.Child(other.Name).Display} is a device, a FIFO or a socket and cannot be copied");
        return items;
    }

    public Stream OpenRead(string path, CancellationToken ct) => catalog.OpenRead(SftpPath.Parse(path), ct);

    public long? FolderSize(string path, CancellationToken ct) =>
        SftpPath.Parse(path) is { IsRoot: false } p ? catalog.FolderSize(p, ct) : throw new NotSupportedException("The size of all hosts together is not counted");

    // ---- writing

    public void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct)
    {
        var p = Below(path);
        var started = false;
        Put(p, null, lastWriteUtc, (link, temp, create) =>
        {
            // Run again on a new connection: what the source gave is gone.
            if (started) throw new SftpConnectException($"The connection to {p.Host} was closed while {p.Display} was written.");
            started = true;
            link.Write(temp, create, source, length, progress, ct);
        }, ct);
        progress(length);
    }

    /// <summary>
    /// Makes or replaces a file: <paramref name="fill"/> writes the new content to a temporary file next to it, which is
    /// then renamed.
    /// </summary>
    /// <param name="newMode">The permissions a new file gets; null: the server's default. A replaced file keeps its own.</param>
    /// <param name="fill">Gets the temporary path, and whether it has to create it.</param>
    void Put(SftpPath p, string? newMode, DateTime? lastWriteUtc, Action<ISftpLink, string, bool> fill, CancellationToken ct)
    {
        string? temp = null;
        var done = false;
        try
        {
            catalog.Use(p, link =>
            {
                var existing = link.Stat(p.Remote, ct);
                if (existing is { Kind: not RemoteKind.File })
                    throw new IOException($"There is already {(existing.Kind == RemoteKind.Folder ? "a folder" : "something that is no file")} at {p.Display}.");
                var dangling = existing is { IsLink: true, Target: null };
                var target = existing?.Target ?? p.Remote;
                // On a second connection the first one's part may still be there.
                if (temp == null) temp = SftpPath.Beside(target, "pcpart");
                else Try(() => link.DeleteFile(temp, ct));
                var mode = dangling ? newMode : existing?.Mode ?? newMode;
                if (mode != null)
                {
                    // Before the content: what only its owner could read must not be readable meanwhile.
                    link.CreateFile(temp, ct);
                    Try(() => link.SetAttributes(temp, "rw" + mode[2..], null, ct));
                }
                fill(link, temp, mode == null);
                if (mode != null || lastWriteUtc != null) Try(() => link.SetAttributes(temp, mode, lastWriteUtc, ct));
                ct.ThrowIfCancellationRequested();
                link.Rename(temp, target, replace: existing != null, ct);
                done = true;
                return true;
            }, ct);
        }
        finally
        {
            if (!done && temp != null) Clean(p, temp);
            catalog.Forget(p);
        }
    }

    /// <summary>For what a server may not support, and a copy is still good without.</summary>
    static void Try(Action call)
    {
        try { call(); }
        catch (Exception e) when (e is SftpRefusedException or SftpDeniedException or DirectoryNotFoundException) { }
    }

    void Clean(SftpPath p, string temp)
    {
        // Also after Ctrl+C, and on a new connection when the old one is gone.
        using var limit = new CancellationTokenSource(CleanupLimit);
        try
        {
            catalog.Use(p, link =>
            {
                link.DeleteFile(temp, limit.Token);
                return true;
            }, limit.Token);
        }
        catch (Exception) { /* keep the error that stopped the copy */ }
    }

    /// <summary>Creates a folder and those above it; one that is there already is fine.</summary>
    public void CreateFolder(string path, CancellationToken ct)
    {
        if (SftpPath.Parse(path).IsHost && Stat(path, ct) != null) return;
        var p = Below(path);
        try
        {
            catalog.Use(p, link =>
            {
                Make(link, p, ct);
                return true;
            }, ct);
        }
        finally { catalog.Forget(p); }
    }

    static void Make(ISftpLink link, SftpPath p, CancellationToken ct)
    {
        if (p.IsHost) return;
        if (link.Stat(p.Remote, ct) is { } existing)
        {
            if (existing.Kind != RemoteKind.Folder) throw new IOException("A file of that name exists: " + p.Display);
            return;
        }
        Make(link, p.Parent, ct);
        try { link.CreateFolder(p.Remote, ct); }
        // Somebody else was faster.
        catch (SftpRefusedException) when (link.Stat(p.Remote, ct) is { Kind: RemoteKind.Folder }) { }
    }

    /// <summary>Deletes a file, a link (not its target) or a folder. Nothing there: nothing to do.</summary>
    public void Delete(string path, bool recurse, CancellationToken ct)
    {
        var p = Below(path);
        try
        {
            catalog.Use(p, link =>
            {
                // The server's word, not a listing's: it decides between a link and a folder.
                if (link.Stat(p.Remote, ct) is not { } item) return true;
                if (item is not { Kind: RemoteKind.Folder, IsLink: false }) link.DeleteFile(p.Remote, ct);
                else if (recurse) DeleteTree(link, p.Remote, ct);
                else
                {
                    try { link.DeleteFolder(p.Remote, ct); }
                    catch (SftpRefusedException e) when (link.List(p.Remote, ct).Count > 0) { throw new IOException("The folder is not empty: " + p.Display, e); }
                }
                return true;
            }, ct);
        }
        finally { catalog.Forget(p); }
    }

    static void DeleteTree(ISftpLink link, string folder, CancellationToken ct)
    {
        foreach (var e in link.List(folder, ct))
        {
            ct.ThrowIfCancellationRequested();
            // Names no SFTP: path can address go too.
            var path = folder + "/" + e.Name;
            if (e is { Kind: RemoteKind.Folder, IsLink: false }) DeleteTree(link, path, ct);
            else link.DeleteFile(path, ct);
        }
        link.DeleteFolder(folder, ct);
    }

    // ---- within the drive

    /// <summary>A file copied by the server, with its time and permissions, when both paths are on one host that offers
    /// it; else false and the caller streams the bytes.</summary>
    public bool TryCopyWithin(string source, string destination, CancellationToken ct)
    {
        var s = Below(source);
        var d = Below(destination);
        if (!catalog.SameHost(s, d)) return false;
        var item = catalog.Use(s, link => link.CanCopyData ? link.Stat(s.Remote, ct) : null, ct);
        if (item is not { Kind: RemoteKind.File }) return false;
        Put(d, item.Mode, item.LastWriteUtc, (link, temp, create) => link.CopyData(s.Remote, temp, item.Length, ct), ct);
        return true;
    }

    /// <summary>
    /// A rename, when both paths are on one host. False when the server refuses, which it also does between two file
    /// systems: SFTP does not say why.
    /// </summary>
    public bool TryMoveWithin(string source, string destination, CancellationToken ct)
    {
        var s = Below(source);
        var d = Below(destination);
        if (!catalog.SameHost(s, d)) return false;
        try
        {
            return catalog.Use(s, link =>
            {
                var existing = link.Stat(d.Remote, ct);
                if (existing is { Kind: RemoteKind.Folder }) return false;
                // Copying instead would write through the link, onto the source, and then delete that.
                if (existing is { IsLink: true, Target: { } target } && target == (link.Stat(s.Remote, ct)?.Target ?? s.Remote))
                    throw new IOException($"{d.Display} is a link to {s.Display}.");
                try { link.Rename(s.Remote, d.Remote, replace: existing != null, ct); }
                catch (SftpRefusedException) { return false; }
                return true;
            }, ct);
        }
        finally
        {
            catalog.Forget(s);
            catalog.Forget(d);
        }
    }

    /// <summary>Rename-Item: never replaces, and never copies.</summary>
    internal void Rename(SftpPath p, string name, CancellationToken ct)
    {
        var target = p.Parent.Child(name);
        try
        {
            catalog.Use(p, link =>
            {
                // Where names have no case, "A" is there when "a" becomes it: the listing tells which.
                var taken = name.Equals(p.Name, StringComparison.OrdinalIgnoreCase)
                    ? link.List(p.Parent.Remote, ct).Any(e => e.Name == name)
                    : link.Stat(target.Remote, ct) != null;
                if (taken) throw new IOException($"An item already exists at {target.Display}.");
                link.Rename(p.Remote, target.Remote, replace: false, ct);
                return true;
            }, ct);
        }
        finally
        {
            catalog.Forget(p);
            catalog.Forget(target);
        }
    }

    /// <summary>Copies a file or a folder (Copy-Item): by the server when it can, else streamed. Returns what was copied,
    /// folders before what is in them.</summary>
    internal List<SftpPath> Copy(SftpPath s, SftpPath d, bool recurse, CancellationToken ct)
    {
        var copied = new List<SftpPath>();
        CopyInto(copied, s, d, catalog.Find(s, ct) ?? throw new FileNotFoundException("There is no item " + s.Display), recurse, ct);
        return copied;
    }

    void CopyInto(List<SftpPath> copied, SftpPath s, SftpPath d, SftpItem item, bool recurse, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (item.PSIsContainer)
        {
            var children = recurse ? Copyable(s, ct) : [];
            CreateFolder(d.ToProviderPath(), ct);
            copied.Add(s);
            foreach (var child in children) CopyInto(copied, s.Child(child.Name), d.Child(child.Name), child, recurse, ct);
            return;
        }
        if (!TryCopyWithin(s.ToProviderPath(), d.ToProviderPath(), ct))
        {
            using var input = catalog.OpenRead(s, ct);
            Write(d.ToProviderPath(), input, input.CanSeek ? input.Length : item.Length ?? 0, item.LastWriteTime?.ToUniversalTime(), _ => { }, ct);
        }
        copied.Add(s);
    }

    /// <summary>Move-Item: a rename, else a copy whose sources are then deleted, and only those.</summary>
    internal void Move(SftpPath s, SftpPath d, CancellationToken ct)
    {
        if (TryMoveWithin(s.ToProviderPath(), d.ToProviderPath(), ct)) return;
        var copied = Copy(s, d, true, ct);
        copied.Reverse();
        foreach (var p in copied) Delete(p.ToProviderPath(), false, ct);
    }
}
