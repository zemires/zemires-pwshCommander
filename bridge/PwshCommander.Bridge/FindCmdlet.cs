// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Management.Automation;
using System.Text;
using System.Text.RegularExpressions;
using Rx = System.Text.RegularExpressions.Regex;

namespace PwshCommander.Bridge;

/// <summary>
/// Finds files and folders by name and, optionally, by content (the app's Alt+F7, like Total Commander's
/// Find Files). Results stream as they are found: FileInfo/DirectoryInfo for the file system (so they
/// format like Get-ChildItem and pipe into Copy-Item, Remove-Item…), and PwshCommander.ArchiveEntry
/// objects for entries inside zip archives (-SearchArchive, or a -Path inside an archive).
/// Hidden and system items are included; junctions and symbolic links to folders are not followed.
/// Online-only files of a cloud folder (OneDrive…) are found by name without downloading them; -Text downloads
/// the files it has to read.
/// </summary>
[Cmdlet(VerbsCommon.Find, "PcItem")]
[OutputType(typeof(FileSystemInfo), typeof(PSObject))]
public sealed class FindPcItemCommand : PSCmdlet
{
    /// <summary>Folders to search (default: the current location); may be a zip archive or a folder inside one.</summary>
    [Parameter(Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("FullName", "PSPath", "LiteralPath")]
    public string[] Path { get; set; } = ["."];

    /// <summary>Name masks (* and ?). A mask without wildcards matches anywhere in the name, as in TC.</summary>
    [Parameter(Position = 1)]
    public string[] Name { get; set; } = ["*"];

    /// <summary>Masks of names to leave out.</summary>
    [Parameter]
    public string[] Exclude { get; set; } = [];

    /// <summary>-Name holds regular expressions (matched against the name, case-insensitive) instead of masks.</summary>
    [Parameter]
    public SwitchParameter Regex { get; set; }

    /// <summary>Folder levels to descend below each path: 0 = only the path itself; -1 (default) = all.</summary>
    [Parameter]
    public int Depth { get; set; } = -1;

    /// <summary>Only files whose content contains this text (folders never match).</summary>
    [Parameter]
    public string? Text { get; set; }

    [Parameter] public SwitchParameter CaseSensitive { get; set; }
    [Parameter] public SwitchParameter WholeWord { get; set; }

    /// <summary>-Text is a regular expression.</summary>
    [Parameter]
    public SwitchParameter TextRegex { get; set; }

    /// <summary>Files that do NOT contain -Text.</summary>
    [Parameter]
    public SwitchParameter NotContaining { get; set; }

    /// <summary>Also look inside archives (zip, 7z, RAR, tar…) found on the way (online-only ones of a cloud folder only with -Text, which downloads them).</summary>
    [Parameter]
    public SwitchParameter SearchArchive { get; set; }

    [Parameter] public SwitchParameter File { get; set; }
    [Parameter] public SwitchParameter Directory { get; set; }

    private Func<string, bool> _nameMatch = _ => true;
    private Func<string, bool> _excluded = _ => false;
    private Rx? _text;
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private long _lastProgress = -1000;
    private int _found;
    private int _folders;
    private int _onlineArchives;

    protected override void BeginProcessing()
    {
        if (Regex)
        {
            var res = Name.Select(n => new Rx(n, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)).ToArray();
            _nameMatch = n => res.Any(r => r.IsMatch(n));
        }
        else _nameMatch = Masks(Name);
        if (Exclude.Length > 0)
        {
            var ex = Masks(Exclude);
            _excluded = ex;
        }
        if (!string.IsNullOrEmpty(Text))
        {
            var pattern = TextRegex ? Text : Rx.Escape(Text);
            if (WholeWord) pattern = $@"(?<!\w)(?:{pattern})(?!\w)";
            var opts = RegexOptions.CultureInvariant | (CaseSensitive ? RegexOptions.None : RegexOptions.IgnoreCase);
            _text = new Rx(pattern, opts);
        }
    }

    /// <summary>Name masks as Find uses them (also Compare-PcFolder): a mask without wildcards matches inside names.</summary>
    internal static Func<string, bool> Masks(IEnumerable<string> masks)
    {
        var patterns = masks
            .Select(m => m.Trim())
            .Where(m => m.Length > 0)
            .Select(m => new WildcardPattern(m.IndexOfAny(['*', '?']) >= 0 ? m : $"*{m}*", WildcardOptions.IgnoreCase))
            .ToArray();
        return patterns.Length == 0 ? _ => true : n => patterns.Any(p => p.IsMatch(n));
    }

    protected override void ProcessRecord()
    {
        foreach (var p in Path)
        {
            if (Stopping) return;
            string full;
            try { full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(p); }
            catch (Exception ex)
            {
                WriteError(new ErrorRecord(ex, "FindPcItemPath", ErrorCategory.InvalidArgument, p));
                continue;
            }
            if (ArchivePath.TrySplit(full, out var zip, out var inner))
            {
                SearchArchiveFile(zip, ArchivePath.Inner(inner), Depth);
            }
            else if (System.IO.File.Exists(full))
            {
                // Any other file named itself (opened as an archive in the panel): its content decides.
                SearchArchiveFile(full, "", Depth);
            }
            else if (System.IO.Directory.Exists(full))
            {
                Walk(new DirectoryInfo(full), Depth);
            }
            else
            {
                WriteError(new ErrorRecord(new DirectoryNotFoundException("Not a folder: " + full), "FindPcItemPath", ErrorCategory.ObjectNotFound, p));
            }
        }
    }

    protected override void EndProcessing()
    {
        WriteProgress(new ProgressRecord(2, "Find", "Done") { RecordType = ProgressRecordType.Completed });
        if (_onlineArchives > 0)
            WriteWarning($"Not searched inside {_onlineArchives} online-only {(_onlineArchives == 1 ? "archive (it" : "archives (they")} would be downloaded).");
    }

    private static readonly EnumerationOptions Children = new()
    {
        RecurseSubdirectories = false,
        IgnoreInaccessible = true,
        AttributesToSkip = 0,
        ReturnSpecialDirectories = false,
    };

    /// <summary>Depth-first, so results come out grouped by folder.</summary>
    private void Walk(DirectoryInfo dir, int levels)
    {
        if (Stopping) return;
        _folders++;
        Progress(dir.FullName);
        IEnumerable<FileSystemInfo> entries;
        try { entries = dir.EnumerateFileSystemInfos("*", Children).OrderBy(e => e is not DirectoryInfo).ThenBy(e => e.Name, StringComparer.OrdinalIgnoreCase).ToList(); }
        catch (Exception ex)
        {
            WriteError(new ErrorRecord(ex, "FindPcItemRead", ErrorCategory.ReadError, dir.FullName));
            return;
        }
        var subdirs = new List<DirectoryInfo>();
        foreach (var e in entries)
        {
            if (Stopping) return;
            var isDir = e is DirectoryInfo;
            if (Matches(e.Name, isDir) && (isDir || ContentMatches(() => OpenFile(e.FullName), e.FullName)))
                Emit(e);
            if (isDir)
            {
                // Junctions and symlinked folders: listed, never entered (no loops, no double results).
                if (levels != 0 && !CloudFiles.IsLink(e)) subdirs.Add((DirectoryInfo)e);
            }
            else if (SearchArchive && levels != 0 && ArchiveFormats.IsArchiveName(e.Name))
            {
                // A search by name never downloads: only a text search opens an online-only archive.
                if (_text is null && CloudFiles.NeedsDownload((int)e.Attributes)) _onlineArchives++;
                else SearchArchiveFile(e.FullName, "", levels - 1);
            }
        }
        foreach (var d in subdirs) Walk(d, levels - 1);
    }

    private bool Matches(string name, bool isDir)
    {
        if (File && isDir || Directory && !isDir) return false;
        if (_text is not null && isDir) return false;
        return _nameMatch(name) && !_excluded(name);
    }

    private static Stream OpenFile(string path) =>
        new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16);

    /// <summary>Text files only (a NUL byte in the first 8 KB makes a file binary): binaries are skipped.</summary>
    private bool ContentMatches(Func<Stream> open, string what)
    {
        if (_text is null) return true;
        bool found;
        try
        {
            using var s = open();
            using var buffered = new BufferedStream(s, 1 << 16);
            var head = new byte[8192];
            var n = buffered.ReadAtLeast(head, head.Length, throwOnEndOfStream: false);
            if (Array.IndexOf(head, (byte)0, 0, n) >= 0 && !LooksUtf16(head, n)) return false;
            using var reader = new StreamReader(new ConcatStream(head, n, buffered), Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            found = false;
            string? line;
            while ((line = reader.ReadLine()) is not null)
            {
                if (_text.IsMatch(line)) { found = true; break; }
                if (Stopping) return false;
            }
        }
        catch (Exception ex)
        {
            WriteError(new ErrorRecord(ex, "FindPcItemRead", ErrorCategory.ReadError, what));
            return false;
        }
        return found != NotContaining;
    }

    /// <summary>UTF-16 text with a byte order mark has NUL bytes but is still text.</summary>
    private static bool LooksUtf16(byte[] b, int n) => n >= 2 && (b[0] == 0xFF && b[1] == 0xFE || b[0] == 0xFE && b[1] == 0xFF);

    private void SearchArchiveFile(string zip, string prefix, int levels)
    {
        if (Stopping) return;
        Progress(zip);
        try
        {
            var index = ArchiveCache.Index(zip);
            var start = prefix.Length == 0 ? "" : prefix + "/";
            if (!index.IsFolder(prefix))
                throw new DirectoryNotFoundException("Not found in the archive: " + ArchivePath.Virtual(zip, prefix));
            // Folders exist explicitly or only through the names of the entries below them.
            var dirs = new SortedDictionary<string, ArchiveItem?>(StringComparer.OrdinalIgnoreCase);
            var files = new List<(string Name, ArchiveItem Item)>();
            foreach (var e in index.Items)
            {
                if (!e.Name.StartsWith(start, StringComparison.OrdinalIgnoreCase)) continue;
                var rel = e.Name[start.Length..];
                if (rel.Length == 0) continue;
                for (var i = rel.IndexOf('/'); i >= 0; i = rel.IndexOf('/', i + 1)) dirs.TryAdd(rel[..i], null);
                if (e.IsFolder) dirs[rel] = e;
                else files.Add((rel, e));
            }
            bool Within(string rel) => levels < 0 || rel.Count(c => c == '/') <= levels;
            foreach (var (rel, entry) in dirs)
            {
                if (Stopping) return;
                if (Within(rel) && Matches(ArchivePath.Leaf(rel), true))
                    Emit(EntryObject(zip, start + rel, ArchivePath.Leaf(rel), true, 0, entry?.Time));
            }
            var named = files.Where(f => Within(f.Name) && Matches(ArchivePath.Leaf(f.Name), false)).ToList();
            if (_text is not null) named = WithText(index, zip, named);
            foreach (var (rel, entry) in named.OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase))
            {
                if (Stopping) return;
                Emit(EntryObject(zip, start + rel, ArchivePath.Leaf(rel), false, entry.Size, entry.Time));
            }
        }
        catch (Exception ex)
        {
            WriteError(new ErrorRecord(ex, "FindPcItemArchive", ErrorCategory.ReadError, zip));
        }
    }

    /// <summary>The files whose content matches, read in one pass over the archive (links and devices have none).</summary>
    private List<(string Name, ArchiveItem Item)> WithText(ArchiveIndex index, string zip, List<(string Name, ArchiveItem Item)> files)
    {
        var hits = new HashSet<int>();
        var readable = new List<ArchiveItem>();
        foreach (var (_, item) in files)
        {
            if (item.Kind == ArchiveItemKind.Skipped) continue;
            if (item.Encrypted)
                WriteError(new ErrorRecord(new NotSupportedException(ArchiveReaders.PasswordMessage), "FindPcItemRead", ErrorCategory.ReadError, ArchivePath.Virtual(zip, item.Name)));
            else readable.Add(item);
        }
        using var reader = index.OpenReader();
        ArchiveReaders.ReadInOrder(reader, readable, (item, open) =>
        {
            if (ContentMatches(open, ArchivePath.Virtual(zip, item.Name))) hits.Add(item.Index);
        }, () => Stopping);
        return files.Where(f => hits.Contains(f.Item.Index)).ToList();
    }

    private static readonly PSMemberSet StandardMembers = new("PSStandardMembers",
    [
        new PSPropertySet("DefaultDisplayPropertySet", ["Mode", "LastWriteTime", "Length", "FullName"]),
    ]);

    private static PSObject EntryObject(string zip, string inner, string name, bool isDir, long length, DateTimeOffset? time)
    {
        var o = new PSObject();
        o.TypeNames.Insert(0, "PwshCommander.ArchiveEntry");
        o.Properties.Add(new PSNoteProperty("Mode", isDir ? "d----" : "-a---"));
        o.Properties.Add(new PSNoteProperty("LastWriteTime", time?.LocalDateTime));
        o.Properties.Add(new PSNoteProperty("Length", isDir || length < 0 ? null : length));
        o.Properties.Add(new PSNoteProperty("Name", name));
        o.Properties.Add(new PSNoteProperty("FullName", ArchivePath.Virtual(zip, inner)));
        o.Properties.Add(new PSNoteProperty("Archive", zip));
        o.Properties.Add(new PSNoteProperty("PSIsContainer", isDir));
        o.Members.Add(StandardMembers);
        return o;
    }

    private void Emit(FileSystemInfo e)
    {
        // The provider notes make results format like Get-ChildItem (grouped under "Directory: …").
        var o = PSObject.AsPSObject(e);
        var parent = e is FileInfo f ? f.DirectoryName : ((DirectoryInfo)e).Parent?.FullName;
        o.Properties.Add(new PSNoteProperty("PSPath", @"Microsoft.PowerShell.Core\FileSystem::" + e.FullName));
        if (parent is not null) o.Properties.Add(new PSNoteProperty("PSParentPath", @"Microsoft.PowerShell.Core\FileSystem::" + parent));
        o.Properties.Add(new PSNoteProperty("PSChildName", e.Name));
        o.Properties.Add(new PSNoteProperty("PSIsContainer", e is DirectoryInfo));
        o.Properties.Add(new PSNoteProperty("PSProvider", SessionState.Provider.GetOne("FileSystem")));
        Emit((object)o);
    }

    private void Emit(object o)
    {
        _found++;
        WriteObject(o);
    }

    private void Progress(string where)
    {
        var now = _clock.ElapsedMilliseconds;
        if (now - _lastProgress < 100) return;
        _lastProgress = now;
        WriteProgress(new ProgressRecord(2, "Find", $"{_found} found · {_folders} folders searched") { CurrentOperation = where });
    }

    /// <summary>The 8 KB already read for the binary check, followed by the rest of the stream.</summary>
    private sealed class ConcatStream(byte[] head, int headLength, Stream rest) : Stream
    {
        private int _pos;
        public override int Read(byte[] buffer, int offset, int count)
        {
            if (_pos < headLength)
            {
                var n = Math.Min(count, headLength - _pos);
                Buffer.BlockCopy(head, _pos, buffer, offset, n);
                _pos += n;
                return n;
            }
            return rest.Read(buffer, offset, count);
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
}
