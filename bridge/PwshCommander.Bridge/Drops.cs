// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Provider;
using System.Runtime.InteropServices;
using System.Text;
using ComTypes = System.Runtime.InteropServices.ComTypes;

namespace PwshCommander.Bridge;

/// <summary>An item of the Drop drive: a dropped virtual file or folder.</summary>
public sealed class DropItem
{
    public string Name { get; init; } = "";
    public bool IsContainer { get; init; }
    public long Length { get; init; }
    public DateTime? LastWriteTime { get; init; }
    /// <summary><c>Drop:\&lt;drop&gt;\&lt;path&gt;</c>.</summary>
    public string Path { get; init; } = "";
    public override string ToString() => Path;
}

/// <summary>
/// Virtual files dropped on the app (classic Outlook's attachments and mails, files inside another app): their
/// content exists only in the source's OLE data object (<c>FileGroupDescriptorW</c> + <c>FileContents</c>), not on
/// disk. The app keeps the data object and marshals it into this session (op <c>dropShare</c>); the drop is then the
/// folder <c>Drop:\&lt;id&gt;</c>, and the confirmed drop is an ordinary typed statement:
/// <c>Copy-PcItem -LiteralPath 'Drop:\3\Invoice.pdf' -Destination C:\x</c> (or Move-PcItem when the source lets the
/// target finish the move later). The drive is a content store, so StoreTransfer copies with its overwrite questions,
/// byte progress, stop handling and a Mark of the Web on each file. Read-only; deleting an item only hides it (a
/// move's last step: the app then tells the source the move succeeded).
/// </summary>
[CmdletProvider(ProviderName, ProviderCapabilities.None)]
public sealed class DropProvider : NavigationCmdletProvider
{
    public const string ProviderName = "Drop";

    protected override ProviderInfo Start(ProviderInfo providerInfo)
    {
        // No module path: the bridge module is in every runspace that copies already (Start-PcJob imports it).
        PcContentStores.Register(ProviderName, DropStore.Instance, "", "file");
        return base.Start(providerInfo);
    }

    protected override Collection<PSDriveInfo> InitializeDefaultDrives() =>
        new() { new PSDriveInfo(ProviderName, ProviderInfo, "", "Files dropped on pwshCommander from other apps", null) };

    protected override bool IsValidPath(string path) => true;

    private static CancellationToken None => CancellationToken.None;

    protected override bool ItemExists(string path) => DropStore.Instance.Stat(path, None) is not null;

    protected override bool IsItemContainer(string path) => DropStore.Instance.Stat(path, None)?.IsFolder == true;

    protected override bool HasChildItems(string path) => IsItemContainer(path) && DropStore.Instance.Children(path, None).Any();

    protected override void GetItem(string path)
    {
        if (DropStore.Instance.Stat(path, None) is { } e) WriteItemObject(Item(DropStore.Norm(path), e), path, e.IsFolder);
        else WriteError(new ErrorRecord(new ItemNotFoundException("Not found: Drop:\\" + DropStore.Norm(path)), "NotFound", ErrorCategory.ObjectNotFound, path));
    }

    protected override void GetChildItems(string path, bool recurse)
    {
        var p = DropStore.Norm(path);
        foreach (var e in DropStore.Instance.Children(p, None).ToList())
        {
            var child = p.Length == 0 ? e.Name : p + "\\" + e.Name;
            WriteItemObject(Item(child, e), child, e.IsFolder);
            if (recurse && e.IsFolder) GetChildItems(child, true);
        }
    }

    protected override void GetChildNames(string path, ReturnContainers returnContainers)
    {
        var p = DropStore.Norm(path);
        foreach (var e in DropStore.Instance.Children(p, None).ToList())
            WriteItemObject(e.Name, p.Length == 0 ? e.Name : p + "\\" + e.Name, e.IsFolder);
    }

    protected override void RemoveItem(string path, bool recurse) => DropStore.Instance.Delete(path, recurse, None);

    private static DropItem Item(string path, PcEntry e) =>
        new() { Name = e.Name, IsContainer = e.IsFolder, Length = e.Length, LastWriteTime = e.LastWriteUtc?.ToLocalTime(), Path = "Drop:\\" + path };
}

/// <summary>One item of a FILEGROUPDESCRIPTORW, as the source gave it.</summary>
public sealed record DropDescriptorItem(string Name, bool IsFolder, long? Length, DateTime? LastWriteUtc);

/// <summary>An item of a drop: its safe path in the drop's folder and the index of its FileContents (-1: a folder).</summary>
internal sealed record DropEntry(string Path, int Index, bool IsFolder, long Length, DateTime? LastWriteUtc);

/// <summary>A shared drop: the source's data object (a proxy, called from MTA threads only) and its items.</summary>
internal sealed class SharedDrop(long id, ComTypes.IDataObject data, IReadOnlyList<DropEntry> entries)
{
    public long Id { get; } = id;
    public ComTypes.IDataObject Data { get; } = data;
    public IReadOnlyList<DropEntry> Entries { get; } = entries;
    /// <summary>Paths a move removed (lower case).</summary>
    public HashSet<string> Removed { get; } = new(StringComparer.OrdinalIgnoreCase);
}

/// <summary>The drops shared with this process, and the content store of the Drop drive over them.</summary>
public sealed class DropStore : IPcContentStore
{
    public static readonly DropStore Instance = new();

    /// <summary>Drops kept at most; the oldest goes (its proxy released) when another arrives.</summary>
    private const int Keep = 16;

    private readonly object _gate = new();
    private readonly List<SharedDrop> _drops = [];

    internal static string Norm(string? path)
    {
        var p = (path ?? "").Replace('/', '\\');
        var q = p.IndexOf("::", StringComparison.Ordinal);
        if (q >= 0) p = p[(q + 2)..];
        if (p.StartsWith(DropProvider.ProviderName + ":", StringComparison.OrdinalIgnoreCase)) p = p[(DropProvider.ProviderName.Length + 1)..];
        return string.Join('\\', p.Split('\\', StringSplitOptions.RemoveEmptyEntries));
    }

    // ------------------------------------------------------------------ sharing (op dropShare)

    /// <summary>
    /// Takes over a data object the app marshaled into this process (<paramref name="objref"/>: the marshal data,
    /// base64) as drop <paramref name="id"/>, and reads its FILEGROUPDESCRIPTORW. Returns the drop's top-level names.
    /// </summary>
    public static object Share(long id, string objref)
    {
        if (id <= 0) throw new ArgumentException("drop must be a positive number");
        var bytes = Convert.FromBase64String(objref);
        var drop = Com.Mta(() =>
        {
            var data = Com.Unmarshal(bytes);
            try
            {
                var entries = Entries(Com.Descriptor(data));
                return new SharedDrop(id, data, entries);
            }
            catch
            {
                Marshal.FinalReleaseComObject(data);
                throw;
            }
        });
        Instance.Add(drop);
        return new { names = drop.Entries.Where(e => !e.Path.Contains('\\')).Select(e => e.Path).ToArray() };
    }

    private void Add(SharedDrop drop)
    {
        List<SharedDrop> gone;
        lock (_gate)
        {
            gone = _drops.Where(d => d.Id == drop.Id).ToList();
            _drops.RemoveAll(d => d.Id == drop.Id);
            _drops.Add(drop);
            while (_drops.Count > Keep)
            {
                gone.Add(_drops[0]);
                _drops.RemoveAt(0);
            }
        }
        foreach (var d in gone) Com.Release(d.Data);
    }

    /// <summary>Forgets a drop (op dropRelease), releasing the source's data object.</summary>
    public static object Release(long id)
    {
        List<SharedDrop> gone;
        lock (Instance._gate)
        {
            gone = Instance._drops.Where(d => d.Id == id).ToList();
            Instance._drops.RemoveAll(d => d.Id == id);
        }
        foreach (var d in gone) Com.Release(d.Data);
        return gone.Count > 0;
    }

    /// <summary>
    /// The drop's items with names Windows accepts: each path segment made safe (<see cref="SafeName"/>) and unique
    /// in its folder; folders that only appear in file names are added. Order: the descriptor's.
    /// </summary>
    public static IReadOnlyList<(string Path, int Index, bool IsFolder, long Length, DateTime? LastWriteUtc)> Plan(IReadOnlyList<DropDescriptorItem> items) =>
        Entries(items).Select(e => (e.Path, e.Index, e.IsFolder, e.Length, e.LastWriteUtc)).ToList();

    private static List<DropEntry> Entries(IReadOnlyList<DropDescriptorItem> items)
    {
        var entries = new List<DropEntry>();
        // Source folder path (lower case) → its safe path; the safe names taken in each safe folder.
        var folders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { [""] = "" };
        var taken = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase) { [""] = new(StringComparer.OrdinalIgnoreCase) };

        string Folder(string[] parts, int count)
        {
            var source = string.Join('\\', parts.Take(count));
            if (folders.TryGetValue(source, out var safe)) return safe;
            var parent = Folder(parts, count - 1);
            var name = Unique(SafeName(parts[count - 1]), taken[parent]);
            safe = parent.Length == 0 ? name : parent + "\\" + name;
            folders[source] = safe;
            taken[safe] = new(StringComparer.OrdinalIgnoreCase);
            entries.Add(new DropEntry(safe, -1, true, 0, null));
            return safe;
        }

        for (var i = 0; i < items.Count; i++)
        {
            var parts = items[i].Name.Replace('/', '\\').Split('\\', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0) parts = ["attachment"];
            if (items[i].IsFolder)
            {
                Folder(parts, parts.Length);
                continue;
            }
            var parent = Folder(parts, parts.Length - 1);
            var name = Unique(SafeName(parts[^1]), taken[parent]);
            entries.Add(new DropEntry(parent.Length == 0 ? name : parent + "\\" + name, i, false, items[i].Length ?? 0, items[i].LastWriteUtc));
        }
        return entries;
    }

    private static readonly System.Text.RegularExpressions.Regex Reserved =
        new(@"^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);

    /// <summary>
    /// A file name Windows accepts, from whatever the source app gave: no path separators, no <c>&lt;&gt;:"|?*</c> or
    /// control characters (each becomes <c>_</c>), no trailing dots or spaces, not a reserved device name, at most 200
    /// characters (the extension kept). Empty: "attachment".
    /// </summary>
    public static string SafeName(string name)
    {
        var sb = new StringBuilder(name.Length);
        foreach (var c in name) sb.Append(c < 0x20 || c == 0x7f || "<>:\"/\\|?*".Contains(c) ? '_' : c);
        var n = sb.ToString().TrimEnd('.', ' ').Trim();
        if (n.Length == 0 || n.All(c => c == '.')) n = "attachment";
        if (Reserved.IsMatch(n)) n = "_" + n;
        if (n.Length > 200)
        {
            var dot = n.LastIndexOf('.');
            var ext = dot > 0 && n.Length - dot <= 20 ? n[dot..] : "";
            n = n[..(200 - ext.Length)].TrimEnd('.', ' ') + ext;
        }
        return n;
    }

    private static string Unique(string name, HashSet<string> taken)
    {
        var n = name;
        if (taken.Contains(n))
        {
            var dot = name.LastIndexOf('.');
            var (stem, ext) = dot > 0 ? (name[..dot], name[dot..]) : (name, "");
            for (var i = 2; taken.Contains(n); i++) n = $"{stem} ({i}){ext}";
        }
        taken.Add(n);
        return n;
    }

    // ------------------------------------------------------------------ the content store

    /// <summary>The drop and the item a path names ('' for the root, the drop alone for its folder).</summary>
    private (SharedDrop? drop, string rest) Find(string path)
    {
        var p = Norm(path);
        if (p.Length == 0) return (null, "");
        var cut = p.IndexOf('\\');
        var idText = cut < 0 ? p : p[..cut];
        var rest = cut < 0 ? "" : p[(cut + 1)..];
        if (!long.TryParse(idText, out var id)) return (null, p);
        lock (_gate) return (_drops.FirstOrDefault(d => d.Id == id), rest);
    }

    private static bool Hidden(SharedDrop d, string path)
    {
        lock (d.Removed) return d.Removed.Any(r => string.Equals(r, path, StringComparison.OrdinalIgnoreCase) || path.StartsWith(r + "\\", StringComparison.OrdinalIgnoreCase));
    }

    private static string Leaf(string path) => path[(path.LastIndexOf('\\') + 1)..];

    public PcEntry? Stat(string path, CancellationToken ct)
    {
        if (Norm(path).Length == 0) return new PcEntry("", true, 0, null);
        var (drop, rest) = Find(path);
        if (drop is null) return null;
        if (rest.Length == 0) return new PcEntry(drop.Id.ToString(), true, 0, null);
        if (Hidden(drop, rest)) return null;
        var e = drop.Entries.FirstOrDefault(x => string.Equals(x.Path, rest, StringComparison.OrdinalIgnoreCase));
        return e is null ? null : new PcEntry(Leaf(e.Path), e.IsFolder, e.Length, e.LastWriteUtc);
    }

    public IEnumerable<PcEntry> Children(string path, CancellationToken ct)
    {
        if (Norm(path).Length == 0)
        {
            lock (_gate) return _drops.Select(d => new PcEntry(d.Id.ToString(), true, 0, null)).ToList();
        }
        var (drop, rest) = Find(path);
        if (drop is null) throw new ItemNotFoundException("Not found: Drop:\\" + Norm(path) + " (the drop was not shared with this session, or it ended)");
        var prefix = rest.Length == 0 ? "" : rest + "\\";
        return drop.Entries
            .Where(e => e.Path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && e.Path.IndexOf('\\', prefix.Length) < 0 && !Hidden(drop, e.Path))
            .Select(e => new PcEntry(Leaf(e.Path), e.IsFolder, e.Length, e.LastWriteUtc))
            .ToList();
    }

    public Stream OpenRead(string path, CancellationToken ct)
    {
        var (drop, rest) = Find(path);
        var e = drop?.Entries.FirstOrDefault(x => !x.IsFolder && string.Equals(x.Path, rest, StringComparison.OrdinalIgnoreCase))
                ?? throw new ItemNotFoundException("Not found: Drop:\\" + Norm(path));
        return Com.Mta(() => Com.Contents(drop!.Data, e.Index, e.Length));
    }

    private static NotSupportedException ReadOnly() => new("Drop:\\ is read-only: files dropped from other apps can only be copied out");

    public void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct) => throw ReadOnly();

    public void CreateFolder(string path, CancellationToken ct) => throw ReadOnly();

    /// <summary>Hides an item (a move's last step); the source learns of the move from the app.</summary>
    public void Delete(string path, bool recurse, CancellationToken ct)
    {
        var (drop, rest) = Find(path);
        if (drop is null || rest.Length == 0 || Stat(path, ct) is not { } e) throw new ItemNotFoundException("Not found: Drop:\\" + Norm(path));
        if (e.IsFolder && !recurse && Children(path, ct).Any()) throw new IOException("The folder is not empty: Drop:\\" + Norm(path));
        lock (drop.Removed) drop.Removed.Add(rest);
    }

    public bool TryCopyWithin(string source, string destination, CancellationToken ct) => false;

    public long? FolderSize(string path, CancellationToken ct)
    {
        var (drop, rest) = Find(path);
        if (drop is null) return null;
        var prefix = rest.Length == 0 ? "" : rest + "\\";
        return drop.Entries.Where(e => !e.IsFolder && e.Path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && !Hidden(drop, e.Path)).Sum(e => e.Length);
    }
}

/// <summary>
/// OLE for dropped data objects. The data object is a proxy into the source's process; it is unmarshaled on, and
/// only ever called from, MTA threads (a proxy of the multithreaded apartment works from any of them), so a call
/// from the pipeline thread (which may be STA) goes through the thread pool.
/// </summary>
internal static class Com
{
    public static T Mta<T>(Func<T> work) =>
        Thread.CurrentThread.GetApartmentState() == ApartmentState.MTA ? work() : Task.Run(work).GetAwaiter().GetResult();

    private static readonly Guid IidIDataObject = new("0000010e-0000-0000-C000-000000000046");

    private const int TymedHGlobal = 1, TymedIStream = 4, TymedIStorage = 8;

    private static readonly short CfDescriptor = (short)RegisterClipboardFormatW("FileGroupDescriptorW");
    private static readonly short CfContents = (short)RegisterClipboardFormatW("FileContents");

    public static ComTypes.IDataObject Unmarshal(byte[] objref)
    {
        Check(CreateStreamOnHGlobal(IntPtr.Zero, true, out var stream));
        try
        {
            stream.Write(objref, objref.Length, IntPtr.Zero);
            stream.Seek(0, 0, IntPtr.Zero);
            var iid = IidIDataObject;
            Check(CoUnmarshalInterface(stream, ref iid, out var unk));
            try { return (ComTypes.IDataObject)Marshal.GetObjectForIUnknown(unk); }
            finally { Marshal.Release(unk); }
        }
        finally { Marshal.ReleaseComObject(stream); }
    }

    public static void Release(ComTypes.IDataObject data)
    {
        try { Mta(() => Marshal.FinalReleaseComObject(data)); }
        catch { /* the source is gone */ }
    }

    public static IReadOnlyList<DropDescriptorItem> Descriptor(ComTypes.IDataObject data)
    {
        var format = new ComTypes.FORMATETC { cfFormat = CfDescriptor, dwAspect = ComTypes.DVASPECT.DVASPECT_CONTENT, lindex = -1, tymed = ComTypes.TYMED.TYMED_HGLOBAL };
        data.GetData(ref format, out var medium);
        try { return DropDescriptor.Parse(HGlobalBytes(medium.unionmember)); }
        finally { ReleaseStgMedium(ref medium); }
    }

    /// <summary>The content of item <paramref name="index"/>: a stream, memory, or a compound file (a mail as .msg).</summary>
    public static Stream Contents(ComTypes.IDataObject data, int index, long length)
    {
        var format = new ComTypes.FORMATETC
        {
            cfFormat = CfContents,
            dwAspect = ComTypes.DVASPECT.DVASPECT_CONTENT,
            lindex = index,
            tymed = ComTypes.TYMED.TYMED_ISTREAM | ComTypes.TYMED.TYMED_HGLOBAL | ComTypes.TYMED.TYMED_ISTORAGE,
        };
        data.GetData(ref format, out var medium);
        try
        {
            switch ((int)medium.tymed)
            {
                case TymedIStream:
                    return new ComStream((ComTypes.IStream)Marshal.GetObjectForIUnknown(medium.unionmember));
                case TymedHGlobal:
                {
                    var bytes = HGlobalBytes(medium.unionmember);
                    // GlobalSize rounds up: the descriptor's size is the file's.
                    var n = length > 0 && length < bytes.Length ? (int)length : bytes.Length;
                    return new MemoryStream(bytes, 0, n, writable: false);
                }
                case TymedIStorage:
                    return StorageFile((IStorage)Marshal.GetObjectForIUnknown(medium.unionmember));
                default:
                    throw new IOException($"The source gave the file's content in a form this cannot read (TYMED {(int)medium.tymed})");
            }
        }
        finally { ReleaseStgMedium(ref medium); }
    }

    /// <summary>A compound file (Outlook gives a mail as one) copied into a temp file, deleted when the stream closes.</summary>
    private static Stream StorageFile(IStorage source)
    {
        var dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "pwshCommander", "drop");
        Directory.CreateDirectory(dir);
        var file = System.IO.Path.Combine(dir, Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            const int create = 0x1000, readWrite = 2, shareExclusive = 0x10;
            Check(StgCreateDocfile(file, create | readWrite | shareExclusive, 0, out var target));
            try
            {
                Check(source.CopyTo(0, IntPtr.Zero, IntPtr.Zero, target));
                Check(target.Commit(0));
            }
            finally { Marshal.ReleaseComObject(target); }
        }
        catch
        {
            try { File.Delete(file); } catch { /* keep the error */ }
            throw;
        }
        finally { Marshal.ReleaseComObject(source); }
        return new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete, 1 << 16, FileOptions.DeleteOnClose | FileOptions.SequentialScan);
    }

    private static byte[] HGlobalBytes(IntPtr h)
    {
        var size = (int)GlobalSize(h);
        var p = GlobalLock(h);
        if (p == IntPtr.Zero) throw new IOException("The source's data could not be read");
        try
        {
            var bytes = new byte[size];
            Marshal.Copy(p, bytes, 0, size);
            return bytes;
        }
        finally { GlobalUnlock(h); }
    }

    private static void Check(int hr)
    {
        if (hr < 0) Marshal.ThrowExceptionForHR(hr);
    }

    /// <summary>A COM IStream as a read-only Stream; every read runs on an MTA thread.</summary>
    private sealed class ComStream(ComTypes.IStream stream) : Stream
    {
        private readonly IntPtr _read = Marshal.AllocHGlobal(sizeof(int));
        private byte[] _buffer = [];
        private bool _disposed;

        public override int Read(byte[] buffer, int offset, int count)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (count == 0) return 0;
            if (_buffer.Length < count) _buffer = new byte[count];
            var n = Mta(() =>
            {
                stream.Read(_buffer, count, _read);
                return Marshal.ReadInt32(_read);
            });
            Buffer.BlockCopy(_buffer, 0, buffer, offset, n);
            return n;
        }

        protected override void Dispose(bool disposing)
        {
            if (!_disposed)
            {
                _disposed = true;
                Marshal.FreeHGlobal(_read);
                try { Mta(() => Marshal.ReleaseComObject(stream)); } catch { /* the source is gone */ }
            }
            base.Dispose(disposing);
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    /// <summary>IStorage up to the members used here (vtable order).</summary>
    [ComImport, Guid("0000000B-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IStorage
    {
        [PreserveSig] int CreateStream(IntPtr name, int mode, int r1, int r2, out IntPtr stream);
        [PreserveSig] int OpenStream(IntPtr name, IntPtr r1, int mode, int r2, out IntPtr stream);
        [PreserveSig] int CreateStorage(IntPtr name, int mode, int r1, int r2, out IntPtr storage);
        [PreserveSig] int OpenStorage(IntPtr name, IntPtr priority, int mode, IntPtr exclude, int r, out IntPtr storage);
        [PreserveSig] int CopyTo(int ciidExclude, IntPtr rgiidExclude, IntPtr snbExclude, IStorage destination);
        [PreserveSig] int MoveElementTo(IntPtr name, IStorage destination, IntPtr newName, int flags);
        [PreserveSig] int Commit(int flags);
    }

    [DllImport("ole32.dll")] private static extern int CreateStreamOnHGlobal(IntPtr hGlobal, bool deleteOnRelease, out ComTypes.IStream stream);
    [DllImport("ole32.dll")] private static extern int CoUnmarshalInterface(ComTypes.IStream stream, ref Guid iid, out IntPtr ppv);
    [DllImport("ole32.dll")] private static extern void ReleaseStgMedium(ref ComTypes.STGMEDIUM medium);
    [DllImport("ole32.dll", CharSet = CharSet.Unicode)] private static extern int StgCreateDocfile(string name, int mode, int reserved, out IStorage storage);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormatW(string format);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr h);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr h);
    [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr h);
}

/// <summary>FILEGROUPDESCRIPTORW as bytes (pure, so it can be tested without a data object).</summary>
public static class DropDescriptor
{
    /// <summary>Size of one FILEDESCRIPTORW.</summary>
    public const int ItemSize = 592;

    private const uint FdAttributes = 0x4, FdWritesTime = 0x20, FdFileSize = 0x40;
    private const uint AttributeDirectory = 0x10;

    public static IReadOnlyList<DropDescriptorItem> Parse(byte[] bytes)
    {
        if (bytes.Length < 4) throw new IOException("The drop's file list is empty");
        var count = BitConverter.ToUInt32(bytes, 0);
        if (count > 10_000 || 4 + (long)count * ItemSize > bytes.Length) throw new IOException("The drop's file list is damaged");
        var items = new List<DropDescriptorItem>((int)count);
        for (var i = 0; i < count; i++)
        {
            var o = 4 + i * ItemSize;
            var flags = BitConverter.ToUInt32(bytes, o);
            var attributes = BitConverter.ToUInt32(bytes, o + 36);
            var writeTime = BitConverter.ToInt64(bytes, o + 56);
            var size = ((long)BitConverter.ToUInt32(bytes, o + 64) << 32) | BitConverter.ToUInt32(bytes, o + 68);
            var nameBytes = bytes.AsSpan(o + 72, 520);
            var name = Encoding.Unicode.GetString(nameBytes);
            var nul = name.IndexOf('\0');
            if (nul >= 0) name = name[..nul];
            DateTime? time = null;
            if ((flags & FdWritesTime) != 0 && writeTime > 0)
                try { time = DateTime.FromFileTimeUtc(writeTime); } catch (ArgumentOutOfRangeException) { }
            items.Add(new DropDescriptorItem(
                name,
                (flags & FdAttributes) != 0 && (attributes & AttributeDirectory) != 0,
                (flags & FdFileSize) != 0 ? size : null,
                time));
        }
        return items;
    }
}
