// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Provider;
using PwshCommander.Bridge;
using PwshCommander.S3.Auth;
using PwshCommander.S3.Rest;

namespace PwshCommander.S3;

/// <summary>
/// The S3: drive: <c>S3:\&lt;profile&gt;\&lt;bucket&gt;\&lt;prefix…&gt;\&lt;key&gt;</c> (root <c>''</c>). Everything it
/// shows comes from <see cref="S3Catalog.Shared"/>: listings always ask S3, existence and item questions answer from a
/// listing of the parent under 5 s old. Every call can be stopped (Ctrl+C), and failures are written as errors: a
/// missing sign-in as AuthenticationError, 403 as PermissionDenied, 404 as ObjectNotFound.
/// </summary>
[CmdletProvider(ProviderName, ProviderCapabilities.ShouldProcess)]
public sealed class S3Provider : NavigationCmdletProvider, IContentCmdletProvider
{
    public const string ProviderName = "S3";

    readonly CancellationTokenSource stop = new();

    CancellationToken Ct => stop.Token;

    static S3Catalog Catalog => S3Catalog.Shared;

    static S3Store Store => S3Store.Shared;

    protected override void StopProcessing() => stop.Cancel();

    protected override ProviderInfo Start(ProviderInfo providerInfo)
    {
        PcContentStores.Register(ProviderName, S3Store.Shared, typeof(S3Provider).Assembly.Location, "cloud");
        return base.Start(providerInfo);
    }

    protected override Collection<PSDriveInfo> InitializeDefaultDrives() =>
        new() { new PSDriveInfo(ProviderName, ProviderInfo, "", "Amazon S3", null) };

    // ---- paths

    static (string Prefix, string Tail) SplitQualifier(string path)
    {
        var q = path.IndexOf("::", StringComparison.Ordinal);
        if (q >= 0) return (path[..(q + 2)], path[(q + 2)..]);
        var colon = path.IndexOf(':');
        var slash = path.IndexOf('\\');
        if (colon > 0 && (slash < 0 || colon < slash)) return (path[..(colon + 1)], path[(colon + 1)..]);
        return ("", path);
    }

    internal static string Normalize(string? path)
    {
        var rest = SplitQualifier((path ?? "").Replace('/', '\\')).Tail;
        return string.Join('\\', rest.Split('\\', StringSplitOptions.RemoveEmptyEntries));
    }

    static S3Path Parse(string path) => S3Path.Parse(Normalize(path));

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
        return p.Level == S3Level.Root || Guarded(path, () => Catalog.Find(p, Ct) != null, false);
    }

    protected override bool IsItemContainer(string path)
    {
        var p = Parse(path);
        return p.Level == S3Level.Root || Guarded(path, () => Catalog.Find(p, Ct)?.PSIsContainer == true, false);
    }

    protected override bool HasChildItems(string path) => IsItemContainer(path);

    protected override void GetItem(string path)
    {
        var p = Parse(path);
        var item = Guarded(path, () => Catalog.Find(p, Ct), null);
        if (item == null)
        {
            if (!Stopping && !failed)
                WriteError(new ErrorRecord(new ItemNotFoundException($"Cannot find path '{p.Display}' because it does not exist."),
                    "PathNotFound", ErrorCategory.ObjectNotFound, path));
            return;
        }
        WriteItemObject(Wrap(item), p.ToProviderPath(), item.PSIsContainer);
    }

    protected override void GetChildItems(string path, bool recurse) => Children(Parse(path), recurse, nameOnly: false);

    protected override void GetChildNames(string path, ReturnContainers returnContainers) => Children(Parse(path), false, nameOnly: true);

    void Children(S3Path p, bool recurse, bool nameOnly)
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

    static PSObject Wrap(S3Item item)
    {
        var o = new PSObject(item);
        o.TypeNames.Insert(0, S3Item.TypeName);
        return o;
    }

    // ---- changes

    protected override void NewItem(string path, string itemTypeName, object newItemValue)
    {
        var p = Parse(path);
        if (!string.IsNullOrEmpty(itemTypeName) && !itemTypeName.Equals("Directory", StringComparison.OrdinalIgnoreCase))
        {
            WriteError(new ErrorRecord(new PSNotSupportedException(
                    "New-Item on the S3: drive makes folders only (-ItemType Directory); copy files there with Copy-PcItem."),
                "S3NewItemType", ErrorCategory.InvalidArgument, path));
            return;
        }
        if (p.Level != S3Level.Key)
        {
            WriteError(new ErrorRecord(new PSNotSupportedException(
                    "Profiles and buckets cannot be created here: create the bucket in the AWS console or with aws s3 mb."),
                "S3NewItemLevel", ErrorCategory.InvalidOperation, path));
            return;
        }
        if (!ShouldProcess(p.Display, "Create folder")) return;
        var made = Guarded(path, () =>
        {
            Store.CreateFolder(p.ToProviderPath(), Ct);
            return true;
        }, false);
        if (made) WriteItemObject(Wrap(S3Item.Folder(p.Name)), p.ToProviderPath(), true);
    }

    protected override void RemoveItem(string path, bool recurse)
    {
        var p = Parse(path);
        if (!ShouldProcess(p.Display, "Remove")) return;
        Guarded(path, () =>
        {
            Store.Delete(p.ToProviderPath(), recurse, Ct);
            return true;
        }, false);
    }

    /// <summary>Rename-Item: a copy inside S3, then the source is deleted (S3 has no rename).</summary>
    protected override void RenameItem(string path, string newName)
    {
        var p = Parse(path);
        if (!S3Path.Addressable(newName ?? ""))
        {
            WriteError(new ErrorRecord(new ArgumentException($"Not a name: '{newName}'."), "S3RenameName", ErrorCategory.InvalidArgument, path));
            return;
        }
        if (p.Level != S3Level.Key)
        {
            WriteError(new ErrorRecord(new PSNotSupportedException("Only objects and folders can be renamed on the S3: drive."),
                "S3RenameLevel", ErrorCategory.InvalidOperation, path));
            return;
        }
        var target = p.Parent.Child(newName!);
        if (!ShouldProcess(p.Display, $"Rename to {newName}")) return;
        Transfer(path, p, target, move: true, recurse: true);
    }

    protected override void CopyItem(string path, string copyPath, bool recurse)
    {
        var p = Parse(path);
        var target = Destination(p, copyPath);
        if (target == null || !ShouldProcess(p.Display, $"Copy to {target.Display}")) return;
        Transfer(path, p, target, move: false, recurse);
    }

    protected override void MoveItem(string path, string destination)
    {
        var p = Parse(path);
        var target = Destination(p, destination);
        if (target == null || !ShouldProcess(p.Display, $"Move to {target.Display}")) return;
        Transfer(path, p, target, move: true, recurse: true);
    }

    S3Path? Destination(S3Path source, string destination)
    {
        var d = Parse(destination);
        var existing = Guarded(destination, () => Catalog.Find(d, Ct), null);
        if (failed) return null;
        if (existing?.PSIsContainer == true) d = d.Child(source.Name);
        return d;
    }

    void Transfer(string path, S3Path source, S3Path target, bool move, bool recurse)
    {
        if (source.Level != S3Level.Key || target.Level != S3Level.Key)
        {
            WriteError(new ErrorRecord(new PSNotSupportedException("Copying and moving on the S3: drive works on objects and folders inside buckets."),
                "S3TransferLevel", ErrorCategory.InvalidOperation, path));
            return;
        }
        if (Key(source) == Key(target) || Key(target).StartsWith(Key(source) + "/", StringComparison.Ordinal))
        {
            WriteError(new ErrorRecord(new IOException($"Cannot copy or move {source.Display} onto itself or into itself."),
                "S3IntoItself", ErrorCategory.InvalidOperation, path));
            return;
        }
        var existing = Guarded(path, () => Catalog.Find(target, Ct), null);
        if (failed) return;
        if (existing != null && !Force.IsPresent)
        {
            WriteError(new ErrorRecord(new IOException($"An item already exists at {target.Display} (use -Force to replace an object)."),
                "S3TargetExists", ErrorCategory.ResourceExists, path));
            return;
        }
        var done = Guarded(path, () =>
        {
            var copied = Store.Copy(source, target, recurse, Ct);
            if (move) Store.DeleteCopied(source, copied, Ct);
            return true;
        }, false);
        if (done && Guarded(path, () => Catalog.Find(target, Ct), null) is { } item)
            WriteItemObject(Wrap(item), target.ToProviderPath(), item.PSIsContainer);
    }

    /// <summary>The profile without case (as found), bucket and key with it.</summary>
    static string Key(S3Path p) => $"{p.Profile.ToLowerInvariant()}\\{p.Bucket}|{p.Key}";

    // ---- errors

    bool failed;

    T Guarded<T>(string path, Func<T> call, T fallback)
    {
        try { return call(); }
        catch (OperationCanceledException) when (Ct.IsCancellationRequested) { return fallback; }
        catch (Exception ex) when (ex is AwsSignInException or S3Exception or NotSupportedException or IOException or CredentialUnavailableException)
        {
            failed = true;
            WriteError(Record(ex, path));
            return fallback;
        }
    }

    internal static ErrorRecord Record(Exception ex, string path) => ex switch
    {
        AwsSignInException or CredentialUnavailableException => new ErrorRecord(ex, "S3SignIn", ErrorCategory.AuthenticationError, path),
        S3Exception { Status: 403 } => new ErrorRecord(ex, "S3PermissionDenied", ErrorCategory.PermissionDenied, path),
        S3Exception { Status: 404 } => new ErrorRecord(ex, "S3NotFound", ErrorCategory.ObjectNotFound, path),
        S3Exception { Status: 0 } => new ErrorRecord(ex, "S3Connection", ErrorCategory.ConnectionError, path),
        NotSupportedException => new ErrorRecord(ex, "S3NotSupported", ErrorCategory.NotImplemented, path),
        IOException => new ErrorRecord(ex, "S3IO", ErrorCategory.WriteError, path),
        _ => new ErrorRecord(ex, "S3Request", ErrorCategory.InvalidOperation, path),
    };

    // ---- content (read-only)

    public IContentReader? GetContentReader(string path)
    {
        var p = Parse(path);
        var stream = Guarded(path, () => Store.OpenRead(p.ToProviderPath(), Ct), null);
        return stream == null ? null : new LineReader(stream);
    }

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

        public void Seek(long offset, SeekOrigin origin) => throw new PSNotSupportedException("Seeking is not supported on the S3: drive.");

        public void Close() => reader.Dispose();

        public void Dispose() => reader.Dispose();
    }

    public object? GetContentReaderDynamicParameters(string path) => null;

    public IContentWriter GetContentWriter(string path) =>
        throw new PSNotSupportedException("Set-Content is not supported on the S3: drive: copy files there with Copy-PcItem.");

    public object? GetContentWriterDynamicParameters(string path) => null;

    public void ClearContent(string path) => throw new PSNotSupportedException("Clear-Content is not supported on the S3: drive.");

    public object? ClearContentDynamicParameters(string path) => null;
}
