// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;

namespace PwshCommander.Bridge;

/// <summary>An item of a content store: a file (with its length) or a folder.</summary>
public sealed record PcEntry(string Name, bool IsFolder, long Length, DateTime? LastWriteUtc);

/// <summary>
/// The content behind a PowerShell provider, so its items take part in Copy-PcItem/Move-PcItem (and, through the
/// app, in viewing and folder sizes) like files (plugin API 1.2). Paths are provider paths as the provider's drive
/// sees them, without the drive (<c>Mem:\in\a.txt</c> → <c>in\a.txt</c>; the drive's root is <c>''</c>), with
/// <c>\</c> between names. Methods run on the calling thread (a pipeline thread or a listing request thread), from
/// any runspace of the process (also thread jobs); they must never touch a runspace. A store keeps its state
/// thread-safe.
/// </summary>
public interface IPcContentStore
{
    /// <summary>The item at a provider path (as the provider's drive sees it, without the drive), or null.
    /// <c>Stat("")</c> is the store's root folder.</summary>
    PcEntry? Stat(string path, CancellationToken ct);

    /// <summary>The children of a folder (one level).</summary>
    IEnumerable<PcEntry> Children(string path, CancellationToken ct);

    Stream OpenRead(string path, CancellationToken ct);

    /// <summary>
    /// Writes a file from a stream of known length, reporting bytes written (the total so far; on any thread).
    /// The target may exist (the user chose to overwrite it); its folder exists or was created with
    /// <see cref="CreateFolder"/>. <paramref name="lastWriteUtc"/>, when given, becomes the file's time if the
    /// store keeps one. A write that throws leaves the target as the store left it: the caller removes a target
    /// that did not exist before.
    /// </summary>
    void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct);

    /// <summary>Creates a folder (and the folders above it). A store without lasting empty folders may do nothing.</summary>
    void CreateFolder(string path, CancellationToken ct);

    /// <summary>Deletes a file, or a folder (with everything below it when <paramref name="recurse"/>).</summary>
    void Delete(string path, bool recurse, CancellationToken ct);

    /// <summary>
    /// Copies inside the store without passing the bytes through this process; false if it cannot (the caller then
    /// streams the bytes). The destination may exist (the user chose to overwrite it).
    /// </summary>
    bool TryCopyWithin(string source, string destination, CancellationToken ct);

    /// <summary>
    /// Moves a file or a whole folder inside the store in one step (a rename); false if it cannot, with nothing changed
    /// (the caller then copies and deletes). A folder's destination does not exist; a file's may (the user chose to
    /// overwrite it). Plugin API 1.22; a store without it is copied from.
    /// </summary>
    bool TryMoveWithin(string source, string destination, CancellationToken ct) => false;

    /// <summary>Total bytes below a folder, or null when the store cannot tell cheaply.</summary>
    long? FolderSize(string path, CancellationToken ct);
}

/// <summary>
/// The registered content stores, by provider name (case-insensitive), one registry per process. A provider
/// registers its store in its <c>Start</c>; registering a name again replaces it.
/// </summary>
public static class PcContentStores
{
    private sealed record Registration(IPcContentStore Store, string ModulePath, string? Icon);

    private static readonly ConcurrentDictionary<string, Registration> Stores = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Registers (or replaces) the store of provider <paramref name="providerName"/>. <paramref name="modulePath"/>
    /// is the module that brings the provider (Start-PcJob's thread job imports it); <paramref name="icon"/> the
    /// drive's icon in the drive menu (a toolbar icon name).
    /// </summary>
    public static void Register(string providerName, IPcContentStore store, string modulePath, string? icon = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerName);
        ArgumentNullException.ThrowIfNull(store);
        Stores[providerName] = new Registration(store, modulePath ?? "", icon);
    }

    /// <summary>
    /// Removes the stores a module registered (the plugin loader, when it unloads a plugin's module), so neither
    /// transfers, jobs nor the drive menu use a store of a plugin that is no longer loaded.
    /// </summary>
    public static void Unregister(string modulePath)
    {
        if (string.IsNullOrEmpty(modulePath)) return;
        foreach (var (name, r) in Stores.ToArray())
            if (string.Equals(r.ModulePath, modulePath, StringComparison.OrdinalIgnoreCase)) Stores.TryRemove(name, out _);
    }

    public static bool TryGet(string providerName, out IPcContentStore store)
    {
        if (providerName is not null && Stores.TryGetValue(providerName, out var r))
        {
            store = r.Store;
            return true;
        }
        store = null!;
        return false;
    }

    /// <summary>The provider names with a store.</summary>
    public static IReadOnlyCollection<string> Names => Stores.Keys.ToArray();

    /// <summary>The modules that bring the stores' providers (distinct, non-empty).</summary>
    public static IReadOnlyCollection<string> ModulePaths =>
        Stores.Values.Select(r => r.ModulePath).Where(p => p.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();

    /// <summary>The icon a provider registered with its store, or null.</summary>
    public static string? Icon(string providerName) =>
        providerName is not null && Stores.TryGetValue(providerName, out var r) ? r.Icon : null;
}

/// <summary>Files and folders on disk as a content store (System.IO); paths are full file-system paths.</summary>
internal sealed class FileSystemStore : IPcContentStore
{
    public static readonly FileSystemStore Instance = new();

    private const int Buffer = 4 << 20;

    private static readonly EnumerationOptions OneLevel = new() { RecurseSubdirectories = false, IgnoreInaccessible = false, AttributesToSkip = 0 };

    public PcEntry? Stat(string path, CancellationToken ct)
    {
        var f = new FileInfo(path);
        if (f.Exists) return new PcEntry(f.Name, false, f.Length, f.LastWriteTimeUtc);
        var d = new DirectoryInfo(path);
        return d.Exists ? new PcEntry(d.Name, true, 0, d.LastWriteTimeUtc) : null;
    }

    public IEnumerable<PcEntry> Children(string path, CancellationToken ct)
    {
        foreach (var fsi in new DirectoryInfo(path).EnumerateFileSystemInfos("*", OneLevel))
        {
            ct.ThrowIfCancellationRequested();
            yield return fsi is FileInfo f
                ? new PcEntry(f.Name, false, f.Length, f.LastWriteTimeUtc)
                : new PcEntry(fsi.Name, true, 0, fsi.LastWriteTimeUtc);
        }
    }

    /// <summary>A junction or folder symlink: transfers do not follow it.</summary>
    public static bool IsLink(string path)
    {
        try { return CloudFiles.IsLink(new DirectoryInfo(path)); }
        catch { return false; }
    }

    public Stream OpenRead(string path, CancellationToken ct) =>
        new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1, FileOptions.SequentialScan);

    /// <summary>
    /// Writes into a temporary file next to the target (<c>&lt;name&gt;.pcpart-&lt;guid&gt;</c>) and moves it over
    /// the target only once every byte is there, so a copy that fails midway leaves an existing file as it was
    /// (and no temporary file).
    /// </summary>
    public void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct)
    {
        var temp = Path.Combine(Path.GetDirectoryName(path) ?? "", Path.GetFileName(path) + ".pcpart-" + Guid.NewGuid().ToString("N"));
        try
        {
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1))
            {
                var buffer = new byte[Buffer];
                long written = 0;
                int n;
                while ((n = source.Read(buffer, 0, buffer.Length)) > 0)
                {
                    ct.ThrowIfCancellationRequested();
                    output.Write(buffer, 0, n);
                    written += n;
                    progress(written);
                }
            }
            if (lastWriteUtc is { } t) File.SetLastWriteTimeUtc(temp, DateTime.SpecifyKind(t, DateTimeKind.Utc));
            File.Move(temp, path, overwrite: true);
        }
        catch
        {
            try { File.Delete(temp); } catch { /* keep the error that stopped the copy */ }
            throw;
        }
    }

    public void CreateFolder(string path, CancellationToken ct)
    {
        if (File.Exists(path)) throw new IOException("A file of that name exists: " + path);
        Directory.CreateDirectory(path);
    }

    public void Delete(string path, bool recurse, CancellationToken ct)
    {
        if (File.Exists(path)) File.Delete(path);
        else if (Directory.Exists(path)) Directory.Delete(path, recurse);
    }

    public bool TryCopyWithin(string source, string destination, CancellationToken ct)
    {
        if (!File.Exists(source)) return false;
        File.Copy(source, destination, overwrite: true);
        return true;
    }

    public long? FolderSize(string path, CancellationToken ct)
    {
        long total = 0;
        var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = 0 };
        var lengths = new System.IO.Enumeration.FileSystemEnumerable<long>(path, (ref System.IO.Enumeration.FileSystemEntry e) => e.Length, options)
        {
            ShouldIncludePredicate = (ref System.IO.Enumeration.FileSystemEntry e) => !e.IsDirectory,
            ShouldRecursePredicate = CloudFiles.MayEnter,
        };
        foreach (var length in lengths)
        {
            ct.ThrowIfCancellationRequested();
            total += length;
        }
        return total;
    }
}
