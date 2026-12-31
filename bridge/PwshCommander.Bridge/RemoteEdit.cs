// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>
/// A content store's file open in an editor (Edit-PcItem in init.ps1, API 1.23): a local copy that is watched, each save
/// of which goes back to the store.
/// <list type="bullet">
/// <item>The copy is <c>%TEMP%\pwshCommander\edit\&lt;pid&gt;-&lt;id&gt;\&lt;name&gt;</c>. Next to that folder, <c>.state</c> holds the
/// size and time of what the store has, so that a later session can tell a copy with unsent changes from the others.</item>
/// <item>A timer compares size and time instead of a FileSystemWatcher: editors save by writing, by renaming over the
/// file or both, and all of these end in another size or time.</item>
/// <item>A file that changed in the store meanwhile is asked about, as a copy asks (<see cref="Overwrite"/>).</item>
/// <item>A save that could not be sent stays in the copy, and is sent with the next save or the next Edit-PcItem.</item>
/// </list>
/// Everything here runs on thread-pool threads or is called by the function; it never touches a runspace.
/// </summary>
public sealed class RemoteEdit
{
    private static readonly TimeSpan Every = TimeSpan.FromMilliseconds(500);
    /// <summary>How long the copy of an ended session with unsent changes is kept.</summary>
    private static readonly TimeSpan KeepUnsent = TimeSpan.FromDays(30);

    private static readonly object Gate = new();
    private static readonly Dictionary<string, RemoteEdit> Edits = new(StringComparer.Ordinal);
    private static readonly string Root = Path.Combine(Path.GetTempPath(), "pwshCommander", "edit");
    private static Timer? _timer;

    /// <summary>Size and time of the local copy.</summary>
    private readonly record struct Mark(long Length, long Ticks)
    {
        public static Mark? Of(string file) => new FileInfo(file) is { Exists: true } f ? new(f.Length, f.LastWriteTimeUtc.Ticks) : null;
        public override string ToString() => string.Create(CultureInfo.InvariantCulture, $"{Length} {Ticks}");
    }

    private readonly string _key;
    private readonly IPcContentStore _store;
    private readonly string _path;
    private readonly string _folder;
    /// <summary>Held while a save is sent.</summary>
    private readonly SemaphoreSlim _sending = new(1, 1);
    private PcEntry _remote;
    private Mark? _sent;
    private Mark? _seen;
    /// <summary>A save that failed or was declined: not tried again by the timer.</summary>
    private Mark? _refused;
    private volatile bool _ready;

    private RemoteEdit(string key, IPcContentStore store, string path, string display, PcEntry remote)
    {
        (_key, _store, _path, _remote, Display) = (key, store, path, remote, display);
        _folder = Path.Combine(Root, $"{Environment.ProcessId}-{Guid.NewGuid().ToString("N")[..8]}");
        Local = Path.Combine(_folder, LocalName(remote.Name));
    }

    /// <summary>The file as its drive names it (<c>SFTP:\web01\etc\hosts</c>).</summary>
    public string Display { get; }

    /// <summary>The local copy.</summary>
    public string Local { get; }

    /// <summary>The name as Windows can have it, its extension kept: it decides the editor's highlighting.</summary>
    internal static string LocalName(string name)
    {
        var bad = Path.GetInvalidFileNameChars();
        var s = new string([.. name.Select(c => Array.IndexOf(bad, c) >= 0 ? '_' : c)]).TrimEnd('.', ' ');
        if (s.Length > 120) s = s[..60] + s[^60..];
        // CON.txt and the like are devices.
        return s.Length == 0 ? "file" : Regex.IsMatch(s, @"^(con|prn|aux|nul|com\d|lpt\d)(\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant) ? "_" + s : s;
    }

    // ---- called by Edit-PcItem

    /// <summary>The edit of a file: the one that is open already, else a new one, which has no local copy yet.</summary>
    public static RemoteEdit Open(string provider, string path, string display)
    {
        if (!PcContentStores.TryGet(provider, out var store))
            throw new NotSupportedException($"Edit-PcItem edits files on disk and on drives that hold files; {display} is an item of {provider}.");
        path = path.Replace('/', '\\').Trim('\\');
        var remote = store.Stat(path, CancellationToken.None) ?? throw new FileNotFoundException("There is no file " + display);
        if (remote.IsFolder) throw new ArgumentException($"{display} is a folder, not a file.");
        var key = provider.ToLowerInvariant() + "|" + path;
        lock (Gate) return Edits.TryGetValue(key, out var open) && File.Exists(open.Local) ? open : new RemoteEdit(key, store, path, display, remote);
    }

    /// <summary>Whether the copy has to be fetched (again): it is new, or the store has another version by now. Never
    /// while it holds changes that were not sent.</summary>
    public bool Outdated()
    {
        if (!_ready) return true;
        if (Mark.Of(Local) != _sent) return false;
        return _store.Stat(_path, CancellationToken.None) is { } now && !Same(now, _remote);
    }

    /// <summary>Before the copy is written: the timer leaves it alone, and the store's version is noted first, so that a
    /// change during the download is asked about later.</summary>
    public void Fetching()
    {
        _ready = false;
        _remote = _store.Stat(_path, CancellationToken.None) ?? throw new FileNotFoundException("There is no file " + Display);
        Directory.CreateDirectory(_folder);
    }

    /// <summary>The copy is complete: from now on its changes are saves.</summary>
    public void Fetched()
    {
        // A read-only copy could not be saved.
        File.SetAttributes(Local, FileAttributes.Normal);
        Sent(Mark.Of(Local));
        _ready = true;
        lock (Gate)
        {
            Edits[_key] = this;
            _timer ??= new Timer(_ => Tick());
            _timer.Change(Every, Every);
        }
    }

    /// <summary>Sends the changes there are, also those that failed before. The result is null, or why they were not sent.</summary>
    public Task<string?> Send() => Task.Run(async () =>
    {
        await _sending.WaitAsync().ConfigureAwait(false);
        try
        {
            for (var tries = 0; ; tries++)
            {
                if (Mark.Of(Local) is not { } mark || mark == _sent) return null;
                if (Try(mark, last: tries >= 10, out var error)) return error;
                await Task.Delay(200).ConfigureAwait(false);
            }
        }
        finally { _sending.Release(); }
    });

    /// <summary>Editing ended: the copy goes.</summary>
    public void Close()
    {
        _ready = false;
        lock (Gate)
        {
            if (Edits.TryGetValue(_key, out var e) && ReferenceEquals(e, this)) Edits.Remove(_key);
            if (Edits.Count == 0) _timer?.Change(Timeout.Infinite, Timeout.Infinite);
        }
        Remove(_folder);
    }

    // ---- the editor's command

    /// <summary>The editor of the app's settings (config.json next to the user's keys.ps1): its command, and whether it
    /// runs in the terminal.</summary>
    public static (string Command, bool InTerminal) Editor(string? keysPath)
    {
        try
        {
            if (!string.IsNullOrEmpty(keysPath) && Path.GetDirectoryName(keysPath) is { } dir && Path.Combine(dir, "config.json") is var file && File.Exists(file))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(file));
                if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("editor", out var e) && e.ValueKind == JsonValueKind.String
                    && e.GetString() is { } command && !string.IsNullOrWhiteSpace(command))
                    return (command, doc.RootElement.TryGetProperty("editorInTerminal", out var t) && t.ValueKind == JsonValueKind.True);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { }
        // DEFAULT_CONFIG.editor.
        return ("Start-Process notepad.exe -ArgumentList {path}", false);
    }

    /// <summary>The command for a file, as the app's F4 makes it (editCmd in ps.ts) without a line to open at.</summary>
    public static string Command(string template, string path)
    {
        var command = Regex.Replace(template, @"\{path\}([^\s'""{}]*\{line\})?", _ => Engine.Quote(path));
        command = Regex.Replace(command, @"\s*[^\s'""{}]*\{line\}", "");
        return template.Contains("{path}") ? command : $"{command} {Engine.Quote(path)}";
    }

    // ---- watching and sending

    private static void Tick()
    {
        List<RemoteEdit> all;
        lock (Gate) all = [.. Edits.Values];
        foreach (var e in all) e.Look();
    }

    private void Look()
    {
        try
        {
            if (!_ready || Mark.Of(Local) is not { } mark) return;
            var settled = mark == _seen;
            _seen = mark;
            // Once a save stands still: an editor may write in several steps.
            if (!settled || mark == _sent || mark == _refused || !_sending.Wait(0)) return;
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try { Try(mark, last: false, out var _); }
                finally { _sending.Release(); }
            });
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Sends one version. False: the file is being written, try again.</summary>
    private bool Try(Mark mark, bool last, out string? error)
    {
        var part = _folder + ".part";
        error = null;
        try
        {
            try
            {
                // Sent from a snapshot: the editor can save again meanwhile.
                File.Copy(Local, part, overwrite: true);
                if (Mark.Of(Local) != mark) return false;
            }
            catch (Exception e) when (!last && e is IOException or UnauthorizedAccessException) { return false; }

            var time = new DateTime(mark.Ticks, DateTimeKind.Utc);
            var now = _store.Stat(_path, CancellationToken.None);
            if (now is not null && !Same(now, _remote))
            {
                var answer = Overwrite.Ask(Display, new ItemFacts(mark.Length, time), new ItemFacts(now.Length, now.LastWriteUtc), "Edit", () => false);
                if (answer is not ("overwrite" or "overwriteAll"))
                {
                    _refused = mark;
                    error = $"it changed there since it was opened. Your version is {Local}";
                    Report(error);
                    return true;
                }
            }
            using (var source = new FileStream(part, FileMode.Open, FileAccess.Read, FileShare.Read))
                _store.Write(_path, source, source.Length, time, _ => { }, CancellationToken.None);
            _remote = _store.Stat(_path, CancellationToken.None) ?? new PcEntry(_remote.Name, false, mark.Length, time);
            Sent(mark);
            Report(null);
            return true;
        }
        // Whatever a store throws: on a pool thread it would end the process.
        catch (Exception e)
        {
            _refused = mark;
            error = $"{e.Message.TrimEnd('.')}. Your version is {Local}";
            Report(error);
            return true;
        }
        finally
        {
            try { File.Delete(part); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    private void Report(string? error) => Engine.Send(new { t = "saved", path = Display, error });

    private void Sent(Mark? mark)
    {
        (_sent, _seen, _refused) = (mark, mark, null);
        try { File.WriteAllText(_folder + ".state", mark?.ToString() ?? ""); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    private static bool Same(PcEntry a, PcEntry b) => a.Length == b.Length && a.LastWriteUtc == b.LastWriteUtc;

    // ---- copies left behind

    /// <summary>
    /// Removes the copies of sessions that ended (closing a tab ends its pwsh at once, with no time to tidy up), but for 30
    /// days not one with changes that were never sent.
    /// </summary>
    internal static void Sweep() => Sweep(Root, DateTime.UtcNow);

    internal static void Sweep(string root, DateTime now)
    {
        try
        {
            if (!Directory.Exists(root)) return;
            foreach (var folder in Directory.GetDirectories(root))
            {
                var name = Path.GetFileName(folder);
                if (name.IndexOf('-') is not (> 0 and var dash) || !int.TryParse(name[..dash], out var pid) || Runs(pid, Directory.GetCreationTimeUtc(folder))) continue;
                if (Unsent(folder) && now - Directory.GetLastWriteTimeUtc(folder) < KeepUnsent) continue;
                Remove(folder);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>A process of that number that is not younger than the folder (then the number was given out again).</summary>
    private static bool Runs(int pid, DateTime created)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            return p.StartTime.ToUniversalTime() <= created;
        }
        catch (ArgumentException) { return false; }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { return true; }
    }

    private static bool Unsent(string folder)
    {
        // No state: the download never ended.
        if (!File.Exists(folder + ".state")) return false;
        var sent = File.ReadAllText(folder + ".state");
        // An editor may have left files of its own next to the copy; the copy is the one whose mark counts.
        var files = Directory.GetFiles(folder);
        return files.Length > 0 && !files.Any(f => Mark.Of(f)?.ToString() == sent);
    }

    private static void Remove(string folder)
    {
        foreach (var file in new[] { folder + ".state", folder + ".part" })
            try { File.Delete(file); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        try { if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* open in an editor: the next session's sweep */ }
    }
}
