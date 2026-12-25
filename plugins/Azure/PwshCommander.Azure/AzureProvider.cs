// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Provider;
using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Connections;
using PwshCommander.Azure.Rest;
using PwshCommander.Bridge;

namespace PwshCommander.Azure;

/// <summary>
/// The Az: drive: <c>Az:\&lt;tenant&gt;\&lt;subscription&gt;\&lt;account&gt;\&lt;container&gt;\&lt;blob path&gt;</c>
/// (root <c>''</c>, so provider paths are <c>tenant\subscription\…</c>). Everything it shows comes from
/// <see cref="AzureCatalog.Shared"/>: listings always ask Azure, existence and item questions answer from a listing
/// of the parent under 5 s old. Every call can be stopped (Ctrl+C), and Azure's failures are written as errors:
/// a missing sign-in as AuthenticationError, 403 as PermissionDenied, 404 as ObjectNotFound.
/// </summary>
[CmdletProvider(ProviderName, ProviderCapabilities.ShouldProcess)]
public sealed class AzureProvider : NavigationCmdletProvider, IContentCmdletProvider
{
    public const string ProviderName = "Azure";

    /// <summary>The drive's name: Az: (the provider stays Azure).</summary>
    public const string DriveName = "Az";

    /// <summary>Cancelled by <see cref="StopProcessing"/>; PowerShell makes a provider instance per operation.</summary>
    readonly CancellationTokenSource stop = new();

    CancellationToken Ct => stop.Token;

    static AzureCatalog Catalog => AzureCatalog.Shared;

    protected override void StopProcessing() => stop.Cancel();

    /// <summary>Registers the content store, so Copy-PcItem/Move-PcItem, jobs, the viewer and folder sizes work on
    /// Az: (registering again replaces it).</summary>
    protected override ProviderInfo Start(ProviderInfo providerInfo)
    {
        PcContentStores.Register(ProviderName, AzureStore.Shared, typeof(AzureProvider).Assembly.Location, "cloud");
        return base.Start(providerInfo);
    }

    static AzureStore Store => AzureStore.Shared;

    protected override Collection<PSDriveInfo> InitializeDefaultDrives() =>
        new() { new PSDriveInfo(DriveName, ProviderInfo, "", "Azure Blob Storage", null) };

    // ---- paths

    /// <summary>A path's qualifier (<c>Module\Azure::</c> or <c>Az:</c>) and the rest.</summary>
    static (string Prefix, string Tail) SplitQualifier(string path)
    {
        var q = path.IndexOf("::", StringComparison.Ordinal);
        if (q >= 0) return (path[..(q + 2)], path[(q + 2)..]);
        var colon = path.IndexOf(':');
        var slash = path.IndexOf('\\');
        // A drive is the first segment; a colon later on is part of a name (a subscription's, a blob's).
        if (colon > 0 && (slash < 0 || colon < slash)) return (path[..(colon + 1)], path[(colon + 1)..]);
        return ("", path);
    }

    /// <summary>The provider path without a qualifier, with <c>\</c> between names and none at either end.</summary>
    internal static string Normalize(string? path)
    {
        var rest = SplitQualifier((path ?? "").Replace('/', '\\')).Tail;
        return string.Join('\\', rest.Split('\\', StringSplitOptions.RemoveEmptyEntries));
    }

    static AzurePath Parse(string path) => AzurePath.Parse(Normalize(path));

    protected override bool IsValidPath(string path) => true;

    protected override string MakePath(string parent, string child)
    {
        parent = (parent ?? "").Replace('/', '\\');
        child = (child ?? "").Replace('/', '\\');
        if (child.Length == 0) return parent;
        var p = parent.TrimEnd('\\');
        if (p.Length == 0) return child.TrimStart('\\');
        return p + "\\" + child.TrimStart('\\');
    }

    protected override string GetParentPath(string path, string root)
    {
        var (prefix, rest) = SplitQualifier((path ?? "").Replace('/', '\\'));
        var normal = string.Join('\\', rest.Split('\\', StringSplitOptions.RemoveEmptyEntries));
        if (normal.Length == 0 || normal.Equals(Normalize(root), StringComparison.OrdinalIgnoreCase)) return "";
        var i = normal.LastIndexOf('\\');
        var parent = i < 0 ? "" : normal[..i];
        if (prefix.EndsWith("::", StringComparison.Ordinal)) return prefix + parent;
        // A drive-relative parent starts with \: PowerShell puts the drive's name and a colon in front of it as it
        // is (the root is ''), so "Az:" + "\contoso.com", and Az:\ for a tenant's parent.
        return (prefix.EndsWith(':') ? prefix : "") + "\\" + parent;
    }

    protected override string GetChildName(string path)
    {
        var normal = Normalize(path);
        return normal[(normal.LastIndexOf('\\') + 1)..];
    }

    // ---- items

    protected override bool ItemExists(string path)
    {
        var p = Parse(path);
        return p.Level == AzureLevel.Root || Guarded(path, () => Catalog.Find(p, Ct) != null, false);
    }

    protected override bool IsItemContainer(string path)
    {
        var p = Parse(path);
        return p.Level == AzureLevel.Root || Guarded(path, () => Catalog.Find(p, Ct)?.PSIsContainer == true, false);
    }

    protected override bool HasChildItems(string path) => IsItemContainer(path);

    protected override void GetItem(string path)
    {
        var p = Parse(path);
        var item = Guarded(path, () => Catalog.Find(p, Ct), null);
        if (item == null)
        {
            if (!Stopping && !failed)
                WriteError(new ErrorRecord(new ItemNotFoundException($"Cannot find path 'Az:\\{p.ToProviderPath()}' because it does not exist."),
                    "PathNotFound", ErrorCategory.ObjectNotFound, path));
            return;
        }
        WriteItemObject(Wrap(item), p.ToProviderPath(), item.PSIsContainer);
    }

    protected override void GetChildItems(string path, bool recurse) => Children(Parse(path), recurse, nameOnly: false);

    protected override void GetChildNames(string path, ReturnContainers returnContainers) => Children(Parse(path), false, nameOnly: true);

    void Children(AzurePath p, bool recurse, bool nameOnly)
    {
        if (Stopping) return;
        var items = Guarded(p.ToProviderPath(), () => Catalog.List(p, Ct, WriteWarning), null);
        if (items == null) return;
        var parent = p.ToProviderPath();
        foreach (var item in items)
        {
            if (Stopping) return;
            var child = parent.Length == 0 ? item.Name : parent + "\\" + item.Name;
            if (nameOnly) WriteItemObject(item.Name, child, item.PSIsContainer);
            else WriteItemObject(Wrap(item), child, item.PSIsContainer);
            if (recurse && item.PSIsContainer) Children(p.Child(item.Name), true, nameOnly);
        }
    }

    static PSObject Wrap(AzureItem item)
    {
        var o = new PSObject(item);
        o.TypeNames.Insert(0, AzureItem.TypeName);
        return o;
    }

    // ---- changes (through the content store)

    /// <summary>New-Item -ItemType Directory: a container at an account, a directory on a hierarchical-namespace
    /// account, else a virtual folder that a copy then fills.</summary>
    protected override void NewItem(string path, string itemTypeName, object newItemValue)
    {
        var p = Parse(path);
        if (!string.IsNullOrEmpty(itemTypeName) && !itemTypeName.Equals("Directory", StringComparison.OrdinalIgnoreCase) &&
            !itemTypeName.Equals("Container", StringComparison.OrdinalIgnoreCase))
        {
            WriteError(new ErrorRecord(new PSNotSupportedException(
                    "New-Item on the Az: drive makes folders and containers only (-ItemType Directory); copy files there with Copy-PcItem."),
                "AzureNewItemType", ErrorCategory.InvalidArgument, path));
            return;
        }
        if (p.Level == AzureLevel.Tenant || p.IsConnectionRoot)
        {
            AddConnection(path, p);
            return;
        }
        if (!ShouldProcess(Display(p), "Create folder")) return;
        var made = Guarded(path, () =>
        {
            Store.NewFolder(p.ToProviderPath(), keepVirtual: true, Ct);
            return true;
        }, false);
        if (!made) return;
        var name = GetChildName(path);
        var item = p.Level == AzureLevel.Container ? new AzureItem { Name = name, PSIsContainer = true, Kind = "Container" } : AzureItem.Folder(name);
        WriteItemObject(Wrap(item), p.ToProviderPath(), true);
    }

    /// <summary>A new folder at the root (F7) is a saved connection of that name: Add-AzureConnection asks for its URL
    /// or connection string in the terminal, so the secret is in no command.</summary>
    void AddConnection(string path, AzurePath p)
    {
        if (p.IsConnectionRoot && Guarded(path, () => Catalog.Find(p, Ct), null) != null)
        {
            WriteError(new ErrorRecord(new IOException($"There is already a connection {p.Tenant}."), "AzureConnectionExists", ErrorCategory.ResourceExists, path));
            return;
        }
        if (failed || !ShouldProcess("Az:\\#" + p.Tenant.TrimStart('#'), "Add a saved connection")) return;
        try
        {
            // The function's own output and errors go where they belong; a wrong name or input is thrown.
            InvokeCommand.InvokeScript("param($n) Add-AzureConnection -Name $n -ErrorAction Stop | Out-Null", p.Tenant);
        }
        catch (RuntimeException e) when (e is not PipelineStoppedException)
        {
            WriteError(new ErrorRecord(new InvalidOperationException((e.InnerException ?? e).Message), "AzureConnectionNotAdded", ErrorCategory.InvalidArgument, path));
            return;
        }
        if (AzureConnections.Shared.Item("#" + p.Tenant.TrimStart('#')) is { } item) WriteItemObject(Wrap(item), item.Name, true);
    }

    protected override void RemoveItem(string path, bool recurse)
    {
        var p = Parse(path);
        if (p.IsConnectionRoot)
        {
            // Only the saved entry; nothing is asked of Azure.
            if (!ShouldProcess(Display(p), "Remove the saved connection (nothing in Azure is deleted)")) return;
            Guarded(path, () =>
            {
                if (Emulator.IsReserved(p.Tenant.TrimStart('#')))
                    throw new NotSupportedException("The local storage emulator is no saved connection: it leaves the list when it stops.");
                if (!AzureConnections.Shared.Remove(p.Tenant)) throw new IOException($"There is no saved connection {p.Tenant}.");
                return true;
            }, false);
            return;
        }
        if (!ShouldProcess(Display(p), "Remove")) return;
        Guarded(path, () =>
        {
            Store.Delete(p.ToProviderPath(), recurse, Ct);
            return true;
        }, false);
    }

    /// <summary>Rename-Item: a copy inside Azure, then the source is deleted (blob storage has no rename).</summary>
    protected override void RenameItem(string path, string newName)
    {
        var p = Parse(path);
        if (string.IsNullOrEmpty(newName) || newName.IndexOfAny(['\\', '/']) >= 0 || newName is "." or "..")
        {
            WriteError(new ErrorRecord(new ArgumentException($"Not a name: '{newName}'."), "AzureRenameName", ErrorCategory.InvalidArgument, path));
            return;
        }
        if (p.Level != AzureLevel.Blob)
        {
            WriteError(new ErrorRecord(new PSNotSupportedException("Only blobs and folders can be renamed on the Az: drive."),
                "AzureRenameLevel", ErrorCategory.InvalidOperation, path));
            return;
        }
        var target = p.Parent.Child(newName);
        if (!ShouldProcess(Display(p), $"Rename to {newName}")) return;
        Transfer(path, p, target, move: true, recurse: true);
    }

    protected override void CopyItem(string path, string copyPath, bool recurse)
    {
        var p = Parse(path);
        var target = Destination(p, copyPath);
        if (target == null || !ShouldProcess(Display(p), $"Copy to {Display(target)}")) return;
        Transfer(path, p, target, move: false, recurse);
    }

    protected override void MoveItem(string path, string destination)
    {
        var p = Parse(path);
        var target = Destination(p, destination);
        if (target == null || !ShouldProcess(Display(p), $"Move to {Display(target)}")) return;
        Transfer(path, p, target, move: true, recurse: true);
    }

    /// <summary>Copy-Item's destination: an existing folder receives the item under its name; else the path
    /// itself.</summary>
    AzurePath? Destination(AzurePath source, string destination)
    {
        var d = Parse(destination);
        var existing = Guarded(destination, () => Catalog.Find(d, Ct), null);
        if (failed) return null;
        if (existing?.PSIsContainer == true) d = d.Child(GetChildName(source.ToProviderPath()));
        return d;
    }

    void Transfer(string path, AzurePath source, AzurePath target, bool move, bool recurse)
    {
        if (source.Level != AzureLevel.Blob || target.Level != AzureLevel.Blob)
        {
            WriteError(new ErrorRecord(new PSNotSupportedException("Copying and moving on the Az: drive works on blobs and folders inside containers."),
                "AzureTransferLevel", ErrorCategory.InvalidOperation, path));
            return;
        }
        if (string.Equals(Key(source), Key(target), StringComparison.Ordinal) || Key(target).StartsWith(Key(source) + "/", StringComparison.Ordinal))
        {
            WriteError(new ErrorRecord(new IOException($"Cannot copy or move {Display(source)} onto itself or into itself."),
                "AzureIntoItself", ErrorCategory.InvalidOperation, path));
            return;
        }
        var existing = Guarded(path, () => Catalog.Find(target, Ct), null);
        if (failed) return;
        if (existing != null && !Force.IsPresent)
        {
            WriteError(new ErrorRecord(new IOException($"An item already exists at {Display(target)} (use -Force to replace a blob)."),
                "AzureTargetExists", ErrorCategory.ResourceExists, path));
            return;
        }
        var done = Guarded(path, () =>
        {
            var copied = Store.Copy(source, target, recurse, Ct);
            // Exactly what was copied: a blob added under the source meanwhile stays.
            if (move) Store.DeleteCopied(source, copied, Ct);
            return true;
        }, false);
        if (done && Guarded(path, () => Catalog.Find(target, Ct), null) is { } item)
            WriteItemObject(Wrap(item), target.ToProviderPath(), item.PSIsContainer);
    }

    static string Display(AzurePath p) => "Az:\\" + p.ToProviderPath();

    /// <summary>Account and container without case, the blob path with it.</summary>
    static string Key(AzurePath p) => $"{p.Tenant}\\{p.Subscription}\\{p.Account}\\{p.Container}".ToLowerInvariant() + "|" + p.BlobPath;

    // ---- errors

    /// <summary>An Azure error was written during this call (no second "not found" for it).</summary>
    bool failed;

    /// <summary>Runs <paramref name="call"/>; Azure's failures become errors (and <paramref name="fallback"/>), a
    /// stopped call ends quietly.</summary>
    T Guarded<T>(string path, Func<T> call, T fallback)
    {
        try { return call(); }
        catch (OperationCanceledException) when (Ct.IsCancellationRequested) { return fallback; }
        catch (Exception ex) when (ex is AzureSignInException or AzureRequestException or NotSupportedException or IOException)
        {
            failed = true;
            WriteError(Record(ex, path));
            return fallback;
        }
    }

    internal static ErrorRecord Record(Exception ex, string path) => ex switch
    {
        AzureSignInException => new ErrorRecord(ex, "AzureSignIn", ErrorCategory.AuthenticationError, path),
        AzureRequestException { Status: 403 } => new ErrorRecord(ex, "AzurePermissionDenied", ErrorCategory.PermissionDenied, path),
        AzureRequestException { Status: 404 } => new ErrorRecord(ex, "AzureNotFound", ErrorCategory.ObjectNotFound, path),
        AzureRequestException { Status: 0 } => new ErrorRecord(ex, "AzureConnection", ErrorCategory.ConnectionError, path),
        NotSupportedException => new ErrorRecord(ex, "AzureNotSupported", ErrorCategory.NotImplemented, path),
        IOException => new ErrorRecord(ex, "AzureIO", ErrorCategory.WriteError, path),
        _ => new ErrorRecord(ex, "AzureRequest", ErrorCategory.InvalidOperation, path),
    };

    // ---- content (read-only: lines of text, read in 8 MiB ranges as they are needed)

    public IContentReader? GetContentReader(string path)
    {
        var p = Parse(path);
        var stream = Guarded(path, () => Store.OpenRead(p.ToProviderPath(), Ct), null);
        return stream == null ? null : new LineReader(stream);
    }

    /// <summary>Get-Content's reader: lines (UTF-8 unless a byte order mark says otherwise), as many as asked for
    /// (all for 0 or less).</summary>
    sealed class LineReader(Stream stream) : IContentReader
    {
        readonly StreamReader reader = new(stream, System.Text.Encoding.UTF8, detectEncodingFromByteOrderMarks: true);

        public IList Read(long readCount)
        {
            var lines = new List<string>();
            string? line;
            while ((readCount <= 0 || lines.Count < readCount) && (line = reader.ReadLine()) != null) lines.Add(line);
            return lines;
        }

        public void Seek(long offset, SeekOrigin origin) => throw new PSNotSupportedException("Seeking is not supported on the Az: drive.");

        public void Close() => reader.Dispose();

        public void Dispose() => reader.Dispose();
    }

    public object? GetContentReaderDynamicParameters(string path) => null;

    public IContentWriter GetContentWriter(string path) =>
        throw new PSNotSupportedException("Set-Content is not supported on the Az: drive: copy files there with Copy-PcItem.");

    public object? GetContentWriterDynamicParameters(string path) => null;

    public void ClearContent(string path) =>
        throw new PSNotSupportedException("Clear-Content is not supported on the Az: drive.");

    public object? ClearContentDynamicParameters(string path) => null;
}
