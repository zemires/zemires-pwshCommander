using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Provider;
using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Rest;

namespace PwshCommander.Azure;

/// <summary>
/// The Azure: drive: <c>Azure:\&lt;tenant&gt;\&lt;subscription&gt;\&lt;account&gt;\&lt;container&gt;\&lt;blob path&gt;</c>
/// (root <c>''</c>, so provider paths are <c>tenant\subscription\…</c>). Everything it shows comes from
/// <see cref="AzureCatalog.Shared"/>: listings always ask Azure, existence and item questions answer from a listing
/// of the parent under 5 s old. Every call can be stopped (Ctrl+C), and Azure's failures are written as errors:
/// a missing sign-in as AuthenticationError, 403 as PermissionDenied, 404 as ObjectNotFound.
/// </summary>
[CmdletProvider(ProviderName, ProviderCapabilities.ShouldProcess)]
public sealed class AzureProvider : NavigationCmdletProvider, IContentCmdletProvider
{
    public const string ProviderName = "Azure";

    /// <summary>Cancelled by <see cref="StopProcessing"/>; PowerShell makes a provider instance per operation.</summary>
    readonly CancellationTokenSource stop = new();

    CancellationToken Ct => stop.Token;

    static AzureCatalog Catalog => AzureCatalog.Shared;

    protected override void StopProcessing() => stop.Cancel();

    protected override Collection<PSDriveInfo> InitializeDefaultDrives() =>
        new() { new PSDriveInfo(ProviderName, ProviderInfo, "", "Azure Blob Storage", null) };

    // ---- paths

    /// <summary>A path's qualifier (<c>Module\Azure::</c> or <c>Azure:</c>) and the rest.</summary>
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
        // is (the root is ''), so "Azure:" + "\contoso.com", and Azure:\ for a tenant's parent.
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
                WriteError(new ErrorRecord(new ItemNotFoundException($"Cannot find path 'Azure:\\{p.ToProviderPath()}' because it does not exist."),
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

    // ---- errors

    /// <summary>An Azure error was written during this call (no second "not found" for it).</summary>
    bool failed;

    /// <summary>Runs <paramref name="call"/>; Azure's failures become errors (and <paramref name="fallback"/>), a
    /// stopped call ends quietly.</summary>
    T Guarded<T>(string path, Func<T> call, T fallback)
    {
        try { return call(); }
        catch (OperationCanceledException) when (Ct.IsCancellationRequested) { return fallback; }
        catch (Exception ex) when (ex is AzureSignInException or AzureRequestException)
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
        _ => new ErrorRecord(ex, "AzureRequest", ErrorCategory.InvalidOperation, path),
    };

    // ---- content (reading arrives with the content store)

    public IContentReader GetContentReader(string path) =>
        throw new PSNotSupportedException("Get-Content is not supported on the Azure: drive yet.");

    public object? GetContentReaderDynamicParameters(string path) => null;

    public IContentWriter GetContentWriter(string path) =>
        throw new PSNotSupportedException("Set-Content is not supported on the Azure: drive: copy files there with Copy-PcItem.");

    public object? GetContentWriterDynamicParameters(string path) => null;

    public void ClearContent(string path) =>
        throw new PSNotSupportedException("Clear-Content is not supported on the Azure: drive.");

    public object? ClearContentDynamicParameters(string path) => null;
}
