// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Provider;
using PwshCommander.Bridge;

namespace PwshCommander.Sftp;

/// <summary>
/// The SFTP: drive: <c>SFTP:\&lt;host&gt;\&lt;absolute remote path&gt;</c> (root <c>''</c>). Everything it shows comes from
/// <see cref="SftpCatalog.Shared"/>. Every call can be stopped (Ctrl+C), and nothing here asks the user: a missing
/// sign-in is an AuthenticationError that names Connect-SftpHost. Read-only, but for New-Item at the root, which
/// remembers a host.
/// </summary>
[CmdletProvider(ProviderName, ProviderCapabilities.ShouldProcess)]
public sealed class SftpProvider : NavigationCmdletProvider, IContentCmdletProvider
{
    public const string ProviderName = "SFTP";

    readonly CancellationTokenSource stop = new();

    CancellationToken Ct => stop.Token;

    static SftpCatalog Catalog => SftpCatalog.Shared;

    protected override void StopProcessing() => stop.Cancel();

    protected override ProviderInfo Start(ProviderInfo providerInfo)
    {
        PcContentStores.Register(ProviderName, SftpStore.Shared, typeof(SftpProvider).Assembly.Location, "server");
        return base.Start(providerInfo);
    }

    protected override Collection<PSDriveInfo> InitializeDefaultDrives() =>
        new() { new PSDriveInfo(ProviderName, ProviderInfo, "", "SSH hosts (SFTP)", null) };

    // ---- paths

    protected override bool IsValidPath(string path) => true;

    protected override string MakePath(string parent, string child)
    {
        parent = (parent ?? "").Replace('/', '\\');
        child = (child ?? "").Replace('/', '\\');
        if (child.Length == 0) return parent;
        var p = parent.TrimEnd('\\');
        return p.Length == 0 ? child.TrimStart('\\') : p + "\\" + child.TrimStart('\\');
    }

    protected override string GetParentPath(string path, string root)
    {
        path = (path ?? "").Replace('/', '\\');
        var rest = SftpPath.WithoutQualifier(path);
        var prefix = path[..^rest.Length];
        var normal = string.Join('\\', rest.Split('\\', StringSplitOptions.RemoveEmptyEntries));
        if (normal.Length == 0 || normal.Equals(SftpPath.Parse(root).ToProviderPath(), StringComparison.Ordinal)) return "";
        var i = normal.LastIndexOf('\\');
        var parent = i < 0 ? "" : normal[..i];
        return prefix.EndsWith("::", StringComparison.Ordinal) ? prefix + parent : prefix + "\\" + parent;
    }

    protected override string GetChildName(string path)
    {
        var normal = SftpPath.WithoutQualifier((path ?? "").Replace('/', '\\')).TrimEnd('\\');
        return normal[(normal.LastIndexOf('\\') + 1)..];
    }

    // ---- items

    protected override bool ItemExists(string path)
    {
        var p = SftpPath.Parse(path);
        return p.IsRoot || Guarded(path, () => Catalog.Find(p, Ct) != null, false);
    }

    protected override bool IsItemContainer(string path)
    {
        var p = SftpPath.Parse(path);
        return p.IsRoot || Guarded(path, () => Catalog.Find(p, Ct)?.PSIsContainer == true, false);
    }

    protected override bool HasChildItems(string path) => IsItemContainer(path);

    protected override void GetItem(string path)
    {
        var p = SftpPath.Parse(path);
        var item = Guarded(path, () => Catalog.Find(p, Ct), null);
        if (item != null) WriteItemObject(Wrap(item), p.ToProviderPath(), item.PSIsContainer);
        else if (!Stopping && !failed)
            WriteError(new ErrorRecord(new ItemNotFoundException($"Cannot find path '{p.Display}' because it does not exist."),
                "PathNotFound", ErrorCategory.ObjectNotFound, path));
    }

    protected override void GetChildItems(string path, bool recurse) => Children(SftpPath.Parse(path), recurse, nameOnly: false);

    protected override void GetChildNames(string path, ReturnContainers returnContainers) => Children(SftpPath.Parse(path), false, nameOnly: true);

    void Children(SftpPath p, bool recurse, bool nameOnly)
    {
        if (Stopping) return;
        var items = Guarded(p.ToProviderPath(), () => Catalog.List(p, Ct,
            n => WriteWarning($"{n} item(s) in {p.Display} have names an SFTP: path cannot address (with \"\\\") and are not shown.")), null);
        if (items == null) return;
        foreach (var item in items)
        {
            if (Stopping) return;
            var child = p.Child(item.Name);
            WriteItemObject(nameOnly ? item.Name : Wrap(item), child.ToProviderPath(), item.PSIsContainer);
            // Not into links, which may lead back up.
            if (recurse && item.PSIsContainer && item.IsLink != true) Children(child, true, nameOnly);
        }
    }

    static PSObject Wrap(SftpItem item)
    {
        var o = new PSObject(item);
        o.TypeNames.Insert(0, SftpItem.TypeName);
        return o;
    }

    // ---- changes

    /// <summary>At the root, remembers a host (F7); elsewhere nothing can be made yet.</summary>
    protected override void NewItem(string path, string itemTypeName, object newItemValue)
    {
        var p = SftpPath.Parse(path);
        if (!p.IsHost) ReadOnly(path);
        else if (ShouldProcess(p.Display, "Remember the host"))
            Guarded(path, () =>
            {
                var made = SftpPath.Parse(SftpCatalog.AddHost(p.Host));
                WriteItemObject(Wrap(Catalog.Find(made, Ct)!), made.ToProviderPath(), true);
                return true;
            }, false);
    }

    protected override void RemoveItem(string path, bool recurse)
    {
        if (!SftpPath.Parse(path).IsHost) ReadOnly(path);
        else
            WriteError(new ErrorRecord(new PSNotSupportedException("Remove-Item does not remove hosts: Remove-SftpHost forgets a remembered one; the others are in ~/.ssh/config."),
                "SftpRemoveHost", ErrorCategory.InvalidOperation, path));
    }

    protected override void RenameItem(string path, string newName) => ReadOnly(path);

    protected override void CopyItem(string path, string copyPath, bool recurse) => ReadOnly(path);

    protected override void MoveItem(string path, string destination) => ReadOnly(path);

    void ReadOnly(string path) =>
        WriteError(new ErrorRecord(new PSNotSupportedException(SftpStore.ReadOnlyMessage), "SftpReadOnly", ErrorCategory.NotImplemented, path));

    // ---- errors

    bool failed;

    T Guarded<T>(string path, Func<T> call, T fallback)
    {
        try { return call(); }
        catch (OperationCanceledException) when (Ct.IsCancellationRequested) { return fallback; }
        catch (Exception ex) when (ex is SftpSignInException or SftpHostKeyException or NotSupportedException or IOException or UnauthorizedAccessException or ArgumentException)
        {
            failed = true;
            WriteError(Record(ex, path));
            return fallback;
        }
    }

    internal static ErrorRecord Record(Exception ex, string path) => ex switch
    {
        SftpSignInException => new ErrorRecord(ex, "SftpSignIn", ErrorCategory.AuthenticationError, path),
        SftpHostKeyException => new ErrorRecord(ex, "SftpHostKey", ErrorCategory.SecurityError, path),
        SftpConnectException => new ErrorRecord(ex, "SftpConnection", ErrorCategory.ConnectionError, path),
        UnauthorizedAccessException => new ErrorRecord(ex, "SftpPermissionDenied", ErrorCategory.PermissionDenied, path),
        DirectoryNotFoundException or FileNotFoundException => new ErrorRecord(ex, "SftpNotFound", ErrorCategory.ObjectNotFound, path),
        NotSupportedException => new ErrorRecord(ex, "SftpNotSupported", ErrorCategory.NotImplemented, path),
        ArgumentException => new ErrorRecord(ex, "SftpArgument", ErrorCategory.InvalidArgument, path),
        _ => new ErrorRecord(ex, "SftpIO", ErrorCategory.ReadError, path),
    };

    // ---- content (read-only)

    public IContentReader? GetContentReader(string path)
    {
        var p = SftpPath.Parse(path);
        var stream = Guarded(path, () => Catalog.OpenRead(p, Ct), null);
        return stream == null ? null : new LineReader(stream);
    }

    sealed class LineReader(Stream stream) : IContentReader
    {
        readonly StreamReader reader = new(stream, System.Text.Encoding.UTF8, detectEncodingFromByteOrderMarks: true);

        public IList Read(long readCount)
        {
            var lines = new List<string>();
            while ((readCount <= 0 || lines.Count < readCount) && reader.ReadLine() is { } line) lines.Add(line);
            return lines;
        }

        public void Seek(long offset, SeekOrigin origin) => throw new PSNotSupportedException("Seeking is not supported on the SFTP: drive.");

        public void Close() => reader.Dispose();

        public void Dispose() => reader.Dispose();
    }

    public object? GetContentReaderDynamicParameters(string path) => null;

    public IContentWriter GetContentWriter(string path) => throw new PSNotSupportedException(SftpStore.ReadOnlyMessage);

    public object? GetContentWriterDynamicParameters(string path) => null;

    public void ClearContent(string path) => throw new PSNotSupportedException(SftpStore.ReadOnlyMessage);

    public object? ClearContentDynamicParameters(string path) => null;
}
