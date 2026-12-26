// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Runspaces;
using Microsoft.PowerShell;

namespace PwshCommander.Bridge;

/// <summary>
/// Background lane: a small runspace pool inside the pwsh process. Listings, drives and
/// file previews run here so they never wait on (or disturb) the user's prompt, but still
/// go through PowerShell providers (FileSystem, Registry, Cert, Env, ...).
/// </summary>
internal sealed class Lister : IDisposable
{
    private const string ListScript = """
        param($p)
        # A bare server (\\server) is its folder on the Network drive: its shares.
        if ($p -match '^\\\\([^\\]+)\\?$') { $p = 'Network:\' + $Matches[1] }
        $r = Resolve-Path -LiteralPath $p -ErrorAction Stop | Select-Object -First 1
        # Network:\server\share\... is the share itself, listed by the FileSystem provider.
        if ($r.Provider.Name -eq 'Network') {
            $unc = [PwshCommander.Bridge.NetworkProvider]::ToUnc($r.ProviderPath)
            if ($unc) { $r = Resolve-Path -LiteralPath $unc -ErrorAction Stop | Select-Object -First 1 }
        }
        # File-system paths without the provider prefix pwsh adds on shares without a drive letter
        # (Microsoft.PowerShell.Core\FileSystem::\\server\share); a share's parent is its server on the Network drive.
        $path = if ($r.Provider.Name -eq 'FileSystem') { $r.ProviderPath } else { $r.Path }
        # The root of a drive on a folder (Temp:\, a cloud folder's OneDrive:\) ends with \: the folder's own path.
        if ($r.Provider.Name -eq 'FileSystem' -and $path.Length -gt 3 -and $path.EndsWith('\') -and $path -notmatch '^\\\\[^\\]+\\[^\\]+\\$') { $path = $path.TrimEnd('\') }
        $parent = if ($path -match '^\\\\([^\\]+)\\[^\\]+\\?$') { 'Network:\' + $Matches[1] }
            elseif ($r.Provider.Name -eq 'Network' -and $path -match '^Network:\\[^\\]+\\?$') { 'Network:\' }
            else { Split-Path -Path $path -Parent }
        $items = @(Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $path -Force -ErrorAction SilentlyContinue -ErrorVariable gciErr)
        # A plugin drive whose -List failed: its message, rather than an empty folder.
        if ($r.Provider.Name -eq 'PcScript' -and $items.Count -eq 0 -and $gciErr.Count -gt 0) { throw $gciErr[0] }
        # A content store's folder (API 1.2), or one of a provider a plugin's module brings, the same way: its
        # provider's message, rather than an empty folder.
        $content = [PwshCommander.Bridge.PcContentStores]::TryGet($r.Provider.Name, [ref]$null)
        if ($items.Count -eq 0 -and $gciErr.Count -gt 0 -and ($content -or [PwshCommander.Bridge.Plugins]::BringsProvider($r.Provider))) { throw $gciErr[0] }
        [pscustomobject]@{
            Content  = $content
            Path     = $path
            Provider = $r.Provider.Name
            Parent   = $parent
            Items    = $items
            Errors   = $gciErr.Count
            Drive    = $(if ($r.Provider.Name -eq 'PcScript') { $r.Drive })
        }
        """;

    private const string DrivesScript = """
        param($stores)
        Get-PSDrive | Where-Object { $_.Provider.Name -in 'FileSystem','Registry','Certificate','Environment','Variable','Function','Alias','Network','PcScript' -or $_.Provider.Name -in $stores -or [PwshCommander.Bridge.Plugins]::BringsProvider($_.Provider) } |
            ForEach-Object {
                [pscustomobject]@{
                    name = $_.Name; root = $_.Root; provider = $_.Provider.Name
                    path = $_.Name + ':\'
                    free = if ($_.Provider.Name -eq 'FileSystem') { [long]$_.Free } else { $null }
                    used = if ($_.Provider.Name -eq 'FileSystem') { [long]$_.Used } else { $null }
                    description = $_.Description
                    icon = if ($_.Provider.Name -eq 'PcScript') { $_.Icon } elseif ($_.Provider.Name -in $stores) { [PwshCommander.Bridge.PcContentStores]::Icon($_.Provider.Name) }
                        elseif ($_.Provider.Name -eq 'FileSystem') { [PwshCommander.Bridge.CloudFiles]::DriveIcon($_.Root) } else { $null }
                }
            }
        """;

    private readonly InitialSessionState _iss;
    private readonly object _poolLock = new();
    private readonly object _openLock = new();
    /// <summary>Null until the plugins are known (<see cref="Ready"/>): the first pool loads them.</summary>
    private Pool? _current;
    private readonly ManualResetEventSlim _ready = new(false);
    /// <summary>How long a request waits for the plugins before a pool opens without them (init.ps1 failed early).</summary>
    private static readonly TimeSpan WaitForPlugins = TimeSpan.FromSeconds(15);

    /// <summary>A runspace pool and the number of requests using it, so a replaced pool closes once they end.</summary>
    private sealed class Pool(RunspacePool runspaces)
    {
        public readonly RunspacePool Runspaces = runspaces;
        public int Users;
        public bool Retired;
    }

    public Lister()
    {
        var iss = NewSessionState();
        // Each runspace loads the plugins the main session loaded (Plugins.Current): pool.ps1 never throws.
        var pool = Path.Combine(Path.GetDirectoryName(typeof(Lister).Assembly.Location)!, "pool.ps1");
        if (File.Exists(pool)) iss.StartupScripts.Add(pool);
        _iss = iss;
        _decorations = new DecorationQueue(RunBudget);
    }

    /// <summary>Deferred columns, colours and folder infos (Decorations.cs), run after the listings.</summary>
    private readonly DecorationQueue _decorations;

    /// <summary>
    /// Runs a script in the pool for at most <paramref name="budget"/> (the wait for the pool included) and returns
    /// its output so far; past the budget the pipeline is stopped without waiting, and its runspace given back when
    /// it ends.
    /// </summary>
    private (List<PSObject> Output, bool Stopped) RunBudget(string script, object[] args, TimeSpan budget)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (!TryTake(budget, out var lease)) return ([], true);
        var output = new PSDataCollection<PSObject>();
        var ps = PowerShell.Create();
        var handedOff = false;
        try
        {
            ps.RunspacePool = lease.Runspaces;
            ps.AddScript(script);
            foreach (var a in args) ps.AddArgument(a);
            var run = ps.BeginInvoke<PSObject, PSObject>(null, output);
            var left = budget - clock.Elapsed;
            if (!run.AsyncWaitHandle.WaitOne(left > TimeSpan.Zero ? left : TimeSpan.Zero))
            {
                var (p, held) = (ps, lease);
                p.BeginStop(_ =>
                {
                    try { p.Dispose(); } catch { /* stopping */ }
                    held.Dispose();
                }, null);
                handedOff = true;
                return (output.ReadAll().ToList(), true);
            }
            ps.EndInvoke(run);
            return (output.ReadAll().ToList(), false);
        }
        finally
        {
            if (!handedOff)
            {
                ps.Dispose();
                lease.Dispose();
            }
        }
    }

    /// <summary>
    /// The folder's tags from the -Test blocks of its folder infos (within <see cref="PcDecorations.TestBudget"/>),
    /// and the first error of each test that failed.
    /// </summary>
    private (string[] Tags, HashSet<string> Passed, Dictionary<string, string>? Errors) FolderTags(string folder, IReadOnlyList<PcFolderInfoDef> infos)
    {
        var passed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var tests = infos.Where(i => i.Test is not null).ToList();
        if (tests.Count == 0) return ([], passed, null);
        Dictionary<string, string>? errors = null;
        var tags = new List<string>();
        try
        {
            var (output, _) = RunBudget(PcDecorations.TestScript, [folder, tests.Select(t => t.Test!).ToArray()], PcDecorations.TestBudget);
            foreach (var o in output)
            {
                if (Unwrap(o.Properties["I"]?.Value) is not int i || i < 0 || i >= tests.Count) continue;
                if (o.Properties["E"]?.Value is { } e) (errors ??= [])[tests[i].Name] = PcColumns.Cell(e);
                else if (Unwrap(o.Properties["V"]?.Value) is true)
                {
                    tags.AddRange(tests[i].Tags);
                    passed.Add(tests[i].Name);
                }
            }
        }
        catch (Exception ex)
        {
            errors ??= [];
            foreach (var t in tests) errors.TryAdd(t.Name, ex.Message);
        }
        return (PcDecorations.CleanTags(tags), passed, errors);
    }

    /// <summary>
    /// Those of <paramref name="want"/> that every one of these file-system folders has from its folder infos' -Test
    /// (only the tests that give a wanted tag run). A failing test counts as false, as its listing reports it.
    /// </summary>
    internal string[] CommonTags(string[] paths, string[] want)
    {
        if (paths.Length == 0) return [];
        var common = PcDecorations.CleanTags(want);
        foreach (var path in paths)
        {
            var infos = PcDecorations.Infos("FileSystem", PcColumns.Folders(path)).Where(i => i.Tags.Intersect(common).Any()).ToList();
            var (tags, _, _) = FolderTags(path, infos);
            common = common.Intersect(tags).ToArray();
            if (common.Length == 0) break;
        }
        return common;
    }

    /// <summary>A listing runspace's session state, without its startup script (Test-PcPlugin uses it too).</summary>
    internal static InitialSessionState NewSessionState()
    {
        var iss = InitialSessionState.CreateDefault2();
        iss.ExecutionPolicy = ExecutionPolicy.Bypass;
        iss.ThreadOptions = PSThreadOptions.ReuseThread;
        // The main session gets it by importing the bridge module (init.ps1); the pool lists it too.
        iss.Providers.Add(new SessionStateProviderEntry(NetworkProvider.ProviderName, typeof(NetworkProvider), null));
        // Plugin drives (Register-PcDrive): each runspace registers its own when it loads the plugins.
        iss.Providers.Add(new SessionStateProviderEntry(ScriptDriveProvider.ProviderName, typeof(ScriptDriveProvider), null));
        // The module's cmdlets (Find-PcItem for the agent's find, and their syntax and help).
        foreach (var (name, type) in AgentOps.Cmdlets()) iss.Commands.Add(new SessionStateCmdletEntry(name, type, null));
        return iss;
    }

    /// <summary>
    /// The plugins are known (Plugins.Publish, nothing changed): opens the first pool if there is none, and lets
    /// the requests waiting for it go. Requests before this wait, so a panel restored to a plugin drive lists.
    /// </summary>
    public void Ready()
    {
        EnsurePool();
        // A reload still on its way (the plugins changed just before) lets the requests go when it is done.
        lock (_readyLock) if (_completed == _generation) _ready.Set();
    }

    // Reloads are numbered: _generation counts the requested ones, _completed is the last one installed. Only the
    // newest reload lets waiting requests go, so a listing never gets an older reload's pool, opened before the
    // newest plugins were published (a reload right after another one).
    private readonly object _readyLock = new();
    private int _generation;
    private int _completed;

    private void EnsurePool()
    {
        lock (_poolLock) if (_current is not null) return;
        lock (_openLock)
        {
            lock (_poolLock) if (_current is not null) return;
            var p = Open();
            lock (_poolLock) _current = p;
        }
    }

    private Pool Open()
    {
        var p = RunspaceFactory.CreateRunspacePool(_iss);
        p.SetMinRunspaces(1);
        p.SetMaxRunspaces(4);
        // Opened runspaces stay: by default the pool closes idle ones after 15 minutes, and a new one loads every
        // plugin first (1.5 s and more), so the first folder opened after a pause waited for it.
        p.CleanupInterval = Timeout.InfiniteTimeSpan;
        p.Open();
        return new Pool(p);
    }

    /// <summary>
    /// A new pool is coming (the plugins changed): requests wait for it (see <see cref="Take"/>). Returns the
    /// reload's number, for <see cref="Reload"/>.
    /// </summary>
    public int Reloading()
    {
        lock (_readyLock)
        {
            _ready.Reset();
            return ++_generation;
        }
    }

    private bool IsNewest(int generation)
    {
        lock (_readyLock) return generation == _generation;
    }

    /// <summary>
    /// A new pool, whose runspaces load the plugins as they are now. Requests already running finish in the old
    /// pool, which closes after the last of them. A reload that a newer one overtook does nothing: the newer one
    /// opens after it (they take turns on _openLock) and sees the newer plugins.
    /// </summary>
    public void Reload(int generation)
    {
        Pool? old = null;
        // Whatever happens, requests waiting for the plugins go on once the newest reload is done (with the pool
        // there is, or a new one).
        try
        {
            lock (_openLock)
            {
                if (!IsNewest(generation)) return;
                var fresh = Open();
                lock (_poolLock)
                {
                    old = _current;
                    _current = fresh;
                    if (old is not null)
                    {
                        old.Retired = true;
                        if (old.Users > 0) old = null;
                    }
                }
            }
        }
        finally
        {
            lock (_readyLock)
            {
                if (generation == _generation)
                {
                    _completed = generation;
                    _ready.Set();
                }
            }
        }
        old?.Runspaces.Dispose();
    }

    /// <summary>
    /// Like <see cref="Take"/>, but waits for the plugins at most <paramref name="wait"/>: false when they are
    /// still loading (a reload in progress).
    /// </summary>
    private bool TryTake(TimeSpan wait, out Lease lease)
    {
        lease = default;
        if (!_ready.IsSet && !_ready.Wait(wait)) return false;
        lease = Take();
        return true;
    }
    /// <summary>
    /// The current pool, counted as in use until the returned scope is disposed. Waits for the plugins first
    /// (see <see cref="Ready"/>); a replaced pool goes on serving until its successor is installed.
    /// </summary>
    private Lease Take()
    {
        // The plugins never arrived (init.ps1 stopped early, Ctrl+C in startup.ps1): stop waiting for them, once.
        if (!_ready.IsSet && !_ready.Wait(WaitForPlugins)) _ready.Set();
        for (;;)
        {
            lock (_poolLock)
            {
                if (_current is { } p)
                {
                    p.Users++;
                    return new Lease(this, p);
                }
            }
            EnsurePool();
        }
    }

    private readonly struct Lease(Lister owner, Pool pool) : IDisposable
    {
        public RunspacePool Runspaces => pool.Runspaces;

        public void Dispose()
        {
            bool close;
            lock (owner._poolLock) close = --pool.Users == 0 && pool.Retired;
            if (close) pool.Runspaces.Dispose();
        }
    }

    public void WarmUp()
    {
        try { List(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)); } catch { /* best effort */ }
    }

    /// <summary>
    /// Runs whatever <paramref name="build"/> adds, in the pool; throws the first error when there is no output.
    /// Past <paramref name="timeout"/> the pipeline is stopped, so it gives its runspace back to the listings.
    /// </summary>
    internal Collection<PSObject> Invoke(Action<PowerShell> build, TimeSpan timeout, string? stopped = null)
    {
        using var lease = Take();
        using var ps = PowerShell.Create();
        ps.RunspacePool = lease.Runspaces;
        build(ps);
        var output = new PSDataCollection<PSObject>();
        var run = ps.BeginInvoke<PSObject, PSObject>(null, output);
        if (!run.AsyncWaitHandle.WaitOne(timeout))
        {
            ps.Stop();
            throw new TimeoutException(stopped ?? $"The search was stopped after {timeout.TotalSeconds:0.#} s: narrow it (folders, names, depth).");
        }
        ps.EndInvoke(run);
        var result = new Collection<PSObject>(output.ToList());
        if (ps.HadErrors && result.Count == 0 && ps.Streams.Error.Count > 0)
            throw ps.Streams.Error[0].Exception;
        return result;
    }

    private Collection<PSObject> Run(string script, params object[] args)
    {
        using var lease = Take();
        using var ps = PowerShell.Create();
        ps.RunspacePool = lease.Runspaces;
        ps.AddScript(script);
        foreach (var a in args) ps.AddArgument(a);
        Collection<PSObject> result;
        try { result = ps.Invoke(); }
        // -ErrorAction Stop: the error itself, without PowerShell's "The running command stopped because…" before it.
        catch (ActionPreferenceStopException ex) when (ex.ErrorRecord?.Exception is { } inner && inner != ex) { throw inner; }
        if (ps.HadErrors && result.Count == 0 && ps.Streams.Error.Count > 0)
            throw ps.Streams.Error[0].Exception;
        return result;
    }

    /// <summary>A folder's items; with <paramref name="format"/>, also their PowerShell table format (ListFormat).</summary>
    public object List(string path, bool format = false)
    {
        path = Paths.Plain(path);
        // A folder inside an archive (or the archive itself, opened like a folder).
        if (ArchivePath.TrySplit(path, out var zip, out var inner)) return Archive.List(zip, inner);
        // Another file, opened as an archive (Ctrl+PageDown): its content decides.
        if (Path.IsPathFullyQualified(path) && File.Exists(path.TrimEnd('\\'))) return Archive.List(path.TrimEnd('\\'), "");
        var result = Run(ListScript, path);
        if (result.Count == 0) throw new InvalidOperationException("Path not found: " + path);
        var r = result[0];
        var items = (r.Properties["Items"].Value as IEnumerable) ?? Array.Empty<object>();
        var entries = new List<Entry>(256);
        var mapped = new List<PSObject>(256);
        foreach (var o in items)
        {
            if (o is null) continue;
            // Some providers' items (Env's DictionaryEntry, Function, Alias) arrive unwrapped.
            var pso = o as PSObject ?? PSObject.AsPSObject(o);
            var e = Map(pso);
            if (e is null) continue;
            entries.Add(e);
            mapped.Add(pso);
        }
        object? fmt = null;
        if (format && mapped.Count > 0)
        {
            // A format that fails leaves the listing as it is: the panel shows its normal columns.
            try
            {
                var f = Run(ListFormat.Script, (object)mapped.ToArray()); // one argument: $items
                if (f.Count > 0) fmt = ListFormat.Columns(f[0], entries);
            }
            catch (Exception ex) { fmt = new { view = "", type = "", columns = Array.Empty<object>(), error = ex.Message }; }
        }
        var parent = Str(r.Properties["Parent"].Value);
        var listPath = Str(r.Properties["Path"].Value) ?? path;
        var provider = Str(r.Properties["Provider"].Value) ?? "";
        // The folder's tags (Register-PcFolderInfo -Test): columns, colours and the app's scoped keys follow them.
        var folders = PcColumns.Folders(listPath);
        var infos = PcDecorations.Infos(provider, folders);
        var (tags, passed, decorErrors) = FolderTags(listPath, infos);
        // Plugin columns (Register-PcColumn) of the normal view.
        List<object>? columns = null;
        var cut = false;
        var defs = format || entries.Count == 0 ? [] : PcColumns.For(provider, listPath, tags);
        if (defs.Count > 0) (columns, cut) = Columns(provider + "|" + listPath, defs, entries, mapped);
        // Deferred work (API 1.7): -Folder columns (headers now, cells later), colour rules, folder infos' -Folder.
        var later = format || entries.Count == 0 ? [] : PcColumns.For(provider, listPath, tags, deferred: true);
        var colors = format || entries.Count == 0 ? [] : PcDecorations.Colors(provider, folders, tags);
        // An info with a -Test runs its -Folder only where the test passed.
        var laterInfos = infos.Where(i => i.Folder is not null && (i.Test is null || passed.Contains(i.Name))).ToList();
        string? decorate = null;
        if (later.Count > 0 || colors.Count > 0 || laterInfos.Count > 0)
        {
            decorate = DecorationQueue.NewId();
            if (later.Count > 0)
            {
                columns ??= [];
                var have = columns.Count;
                columns.AddRange(later.Select(d => (object)new { name = d.Name, width = d.Width, align = d.Align, deferred = true }));
                for (var i = 0; i < entries.Count; i++)
                {
                    var c = new string[columns.Count];
                    Array.Fill(c, "");
                    if (entries[i].c is { } had) Array.Copy(had, c, Math.Min(had.Length, have));
                    entries[i] = entries[i] with { c = c };
                }
            }
            _decorations.Enqueue(new DecorationJob
            {
                Key = provider + "|" + listPath,
                Ids = [decorate],
                Path = listPath,
                Names = entries.Select(e => e.n).ToArray(),
                Items = mapped.ToArray(),
                Columns = later,
                Colors = colors,
                Infos = laterInfos,
            });
        }
        return new
        {
            path = listPath,
            provider,
            parent = string.IsNullOrEmpty(parent) ? null : parent,
            errors = Convert.ToInt32(r.Properties["Errors"].Value),
            items = entries,
            format = fmt,
            columns,
            columnsCut = cut,
            pcDrive = (r.Properties["Drive"].Value is PSObject { BaseObject: PcDriveInfo pd } ? pd : r.Properties["Drive"].Value as PcDriveInfo)?.Describe(),
            content = Unwrap(r.Properties["Content"].Value) is true ? (bool?)true : null,
            space = provider == "FileSystem" ? DiskSpace.Of(listPath) : null,
            tags = tags.Length > 0 ? tags : null,
            decorate,
            decorErrors,
        };
    }

    /// <summary>
    /// Computes the plugin columns' cells in the pool, within <see cref="PcColumns.Budget"/> and for at most
    /// <see cref="PcColumns.MaxItems"/> items; every entry gets a cell per column ('' where none was computed).
    /// </summary>
    private (List<object> columns, bool cut) Columns(string key, IReadOnlyList<PcColumnDef> defs, List<Entry> entries, List<PSObject> items)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var cells = new string[entries.Count][];
        var errors = new string?[defs.Count];
        var cut = entries.Count > PcColumns.MaxItems;
        // Rows that arrive after the listing returned (a stopping pipeline) are dropped.
        var done = false;
        var output = new PSDataCollection<PSObject>();
        output.DataAdded += (_, a) =>
        {
            var o = output[a.Index];
            lock (cells)
            {
                if (done) return;
                if (o.Properties["I"]?.Value is int i && i >= 0 && i < cells.Length && o.Properties["V"]?.Value is { } v)
                {
                    var vals = (v is PSObject pv ? pv.BaseObject : v) as object?[] ?? [];
                    cells[i] = defs.Select((_, c) => c < vals.Length ? PcColumns.Cell(vals[c]) : "").ToArray();
                }
                else if (o.Properties["C"]?.Value is int c && c >= 0 && c < errors.Length)
                    errors[c] = PcColumns.Cell(o.Properties["E"]?.Value);
            }
        };
        // A folder whose previous run still blocks (a value PowerShell cannot stop) gets no second one, so such
        // values cannot take every runspace of the pool.
        if (!ColumnRuns.TryAdd(key, 0)) cut = true;
        else
        {
            PowerShell? ps = null;
            Lease? lease = null;
            var handedOff = false;
            try
            {
                // The wait for the pool (a reload in progress) counts against the budget too.
                if (TryTake(PcColumns.Budget, out var l))
                {
                    lease = l;
                    ps = PowerShell.Create();
                    ps.RunspacePool = l.Runspaces;
                    ps.AddScript(PcColumns.Script).AddArgument(items.ToArray()).AddArgument(defs.Select(d => d.Script).ToArray()).AddArgument(PcColumns.MaxItems);
                    var run = ps.BeginInvoke<PSObject, PSObject>(null, output);
                    var left = PcColumns.Budget - clock.Elapsed;
                    if (!run.AsyncWaitHandle.WaitOne(left > TimeSpan.Zero ? left : TimeSpan.Zero))
                    {
                        cut = true;
                        // Stop without waiting: a blocking .NET call ends when it ends. The runspace (and the folder's
                        // slot) is given back then.
                        var (p, held) = (ps, l);
                        p.BeginStop(_ =>
                        {
                            try { p.Dispose(); } catch { /* stopping */ }
                            held.Dispose();
                            ColumnRuns.TryRemove(key, out byte _);
                        }, null);
                        handedOff = true;
                    }
                    else ps.EndInvoke(run);
                }
                else cut = true;
            }
            catch (Exception ex)
            {
                // The columns failed as a whole: the listing still comes back, with their message.
                lock (cells) for (var c = 0; c < errors.Length; c++) errors[c] ??= ex.Message;
            }
            finally
            {
                if (!handedOff)
                {
                    ps?.Dispose();
                    lease?.Dispose();
                    ColumnRuns.TryRemove(key, out _);
                }
            }
        }
        string[][] got;
        string?[] errs;
        lock (cells)
        {
            done = true;
            got = (string[][])cells.Clone();
            errs = (string?[])errors.Clone();
        }
        var empty = new string[defs.Count];
        Array.Fill(empty, "");
        for (var i = 0; i < entries.Count; i++) entries[i] = entries[i] with { c = got[i] ?? empty };
        var columns = defs.Select((d, c) => errs[c] is { } e
            ? (object)new { name = d.Name, width = d.Width, align = d.Align, error = e }
            : new { name = d.Name, width = d.Width, align = d.Align }).ToList();
        return (columns, cut || got.Any(x => x is null));
    }

    /// <summary>Folders (provider|path) whose plugin columns are being computed.</summary>
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> ColumnRuns = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>Pipeline output arrives wrapped in PSObject; unwrap before casting.</summary>
    private static string? Str(object? o) => (o is PSObject p ? p.BaseObject : o) as string;

    internal static Entry? Map(PSObject pso)
    {
        if (pso.BaseObject is FileSystemInfo fsi)
        {
            var attrs = fsi.Attributes;
            var isDir = (attrs & FileAttributes.Directory) != 0;
            return new Entry(
                fsi.Name,
                isDir,
                isDir ? -1 : ((FileInfo)fsi).Length,
                new DateTimeOffset(fsi.LastWriteTimeUtc).ToUnixTimeMilliseconds(),
                AttrString(attrs));
        }
        // Without the provider's notes (a value type such as DictionaryEntry loses them when unwrapped): the key or name.
        var name = pso.Properties["PSChildName"]?.Value as string
            ?? (pso.BaseObject is DictionaryEntry de ? de.Key?.ToString() : pso.Properties["Name"]?.Value as string);
        if (string.IsNullOrEmpty(name)) return null;
        var container = pso.Properties["PSIsContainer"]?.Value is true;
        // Items that carry a size and a date (a plugin drive's, typically) show them; a folder too when it has one
        // (a process with children in Proc: shows its memory).
        var size = Unwrap(pso.Properties["Length"]?.Value) is IConvertible n and not string and not bool
            ? SafeLong(n) : -1;
        var date = Unwrap(pso.Properties["LastWriteTime"]?.Value) is DateTime dt
            ? new DateTimeOffset(dt.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(dt, DateTimeKind.Local) : dt).ToUnixTimeMilliseconds() : 0;
        return new Entry(name, container, size, date, "");
    }

    private static object? Unwrap(object? o) => o is PSObject p ? p.BaseObject : o;

    private static long SafeLong(IConvertible n)
    {
        try { return n.ToInt64(System.Globalization.CultureInfo.InvariantCulture); }
        catch { return -1; }
    }

    private static string AttrString(FileAttributes a)
    {
        Span<char> buf = stackalloc char[5];
        var n = 0;
        if ((a & FileAttributes.ReadOnly) != 0) buf[n++] = 'r';
        if ((a & FileAttributes.Hidden) != 0) buf[n++] = 'h';
        if ((a & FileAttributes.System) != 0) buf[n++] = 's';
        if ((a & FileAttributes.Archive) != 0) buf[n++] = 'a';
        if ((a & FileAttributes.ReparsePoint) != 0) buf[n++] = 'l';
        return new string(buf[..n]);
    }

    public object Drives()
    {
        var list = new List<Dictionary<string, object?>>();
        foreach (var o in Run(DrivesScript, (object)PcContentStores.Names.ToArray()))
        {
            var d = new Dictionary<string, object?>();
            foreach (var p in o.Properties) d[p.Name] = p.Value;
            list.Add(d);
        }
        return list;
    }

    /// <summary>Head of a file for the quick viewer (F3). Returns text, or null for binary content.</summary>
    public object Read(string path, int maxBytes)
    {
        if (ArchivePath.TrySplit(path, out var zip, out var inner) && inner.Length > 0) return Archive.Read(zip, inner, maxBytes);
        if (!Path.IsPathFullyQualified(path) && DriveRead(path, maxBytes) is { } driveHead) return driveHead;
        var (full, store, storePath) = ResolveTarget(path);
        if (store is not null)
        {
            using var cts = new CancellationTokenSource(StoreTimeout);
            var stat = store.Stat(storePath!, cts.Token);
            if (stat is null || stat.IsFolder) throw new InvalidOperationException("Not a file: " + path);
            using var stream = store.OpenRead(storePath!, cts.Token);
            var sbuf = new byte[(int)Math.Min(stat.Length, maxBytes)];
            var sread = stream.ReadAtLeast(sbuf, sbuf.Length, throwOnEndOfStream: false);
            return Head(path, stat.Length, sbuf, sread);
        }
        if (full is null || !File.Exists(full))
        {
            // An item of another provider (a plugin drive's, Env:, Function:…): its properties as text, the way
            // Format-List shows them (a plugin's list view when it ships one).
            if (maxBytes > 0 && ItemText(path) is { } text)
                return new { path, size = (long)text.Length, truncated = false, binary = false, text };
            throw new InvalidOperationException("Not a file: " + path);
        }
        using var fs = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var len = fs.Length;
        var buf = new byte[(int)Math.Min(len, maxBytes)];
        var read = fs.ReadAtLeast(buf, buf.Length, throwOnEndOfStream: false);
        return Head(full, len, buf, read);
    }

    /// <summary>
    /// Bytes at an offset of a file, for the viewer's hex mode (#164): on disk, in a zip, or in a content store
    /// (seeking when its stream can, else reading forward). Items of other providers have no bytes.
    /// </summary>
    public object ReadRange(string path, long offset, int length)
    {
        RangeRead.Check(offset, length);
        if (ArchivePath.TrySplit(path, out var zip, out var inner) && inner.Length > 0) return RangeRead.FromArchive(zip, inner, offset, length);
        var (full, store, storePath) = Path.IsPathFullyQualified(path) ? (path, null, null) : ResolveTarget(path);
        if (store is not null)
        {
            using var cts = new CancellationTokenSource(StoreTimeout);
            var stat = store.Stat(storePath!, cts.Token);
            if (stat is null || stat.IsFolder) throw new InvalidOperationException("Not a file: " + path);
            var sbuf = new byte[(int)Math.Clamp(stat.Length - offset, 0, length)];
            if (sbuf.Length == 0) return RangeRead.Reply(path, stat.Length, offset, sbuf, 0);
            using var stream = store.OpenRead(storePath!, cts.Token);
            return RangeRead.Reply(path, stat.Length, offset, sbuf, RangeRead.FromStream(stream, offset, sbuf, cts.Token));
        }
        if (full is null || !File.Exists(full)) throw new InvalidOperationException("Not a file: " + path);
        using var fs = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1);
        var len = fs.Length;
        var buf = new byte[(int)Math.Clamp(len - offset, 0, length)];
        return RangeRead.Reply(full, len, offset, buf, buf.Length == 0 ? 0 : RangeRead.FromStream(fs, offset, buf));
    }

    /// <summary>
    /// Finds byte patterns in a file for the viewer's hex mode (#165), where ReadRange reads: on disk, in a zip (its
    /// entry inflated from the start: backward means reading up to the offset) or in a content store.
    /// </summary>
    public object FindBytes(string path, byte[][] patterns, bool ignoreCase, long from, bool back, TimeSpan budget)
    {
        ByteFind.Result r;
        long size;
        if (ArchivePath.TrySplit(path, out var zip, out var inner) && inner.Length > 0)
        {
            // The app gives up after 15 s, and the search needs some of them.
            var clock = System.Diagnostics.Stopwatch.StartNew();
            var wait = TimeSpan.FromSeconds(12);
            var index = ArchiveCache.Index(zip, wait);
            var item = Archive.FileIn(index, inner);
            var isZip = index.Format.Kind == ArchiveKind.Zip;
            using var reader = isZip ? index.OpenReader() : null;
            using var s = reader?.Open(item) ?? ArchiveCache.Content(index, item, wait - clock.Elapsed > TimeSpan.Zero ? wait - clock.Elapsed : TimeSpan.Zero);
            size = isZip ? item.Size : s.Length;
            var left = TimeSpan.FromSeconds(14) - clock.Elapsed;
            r = ByteFind.Search(s, size, patterns, ignoreCase, from, back, left < budget ? left : budget);
        }
        else
        {
            var (full, store, storePath) = Path.IsPathFullyQualified(path) ? (path, null, null) : ResolveTarget(path);
            if (store is not null)
            {
                using var cts = new CancellationTokenSource(ByteFind.Budget + StoreTimeout);
                var stat = store.Stat(storePath!, cts.Token);
                if (stat is null || stat.IsFolder) throw new InvalidOperationException("Not a file: " + path);
                size = stat.Length;
                using var s = store.OpenRead(storePath!, cts.Token);
                r = ByteFind.Search(s, size, patterns, ignoreCase, from, back, budget, cts.Token);
            }
            else
            {
                if (full is null || !File.Exists(full)) throw new InvalidOperationException("Not a file: " + path);
                using var fs = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1);
                size = fs.Length;
                r = ByteFind.Search(fs, size, patterns, ignoreCase, from, back, budget);
            }
        }
        return new { path, size, offset = r.Offset, index = r.Index, stopped = r.Stopped, reached = r.Reached };
    }

    /// <summary>
    /// The viewer's text of a plugin drive's item (Register-PcDrive -Read, API 1.3), or null when the path is on
    /// another provider. -Read runs in the pool runspace that resolved the path, on its pipeline thread.
    /// </summary>
    private object? DriveRead(string path, int maxBytes)
    {
        Collection<PSObject> result;
        try
        {
            result = Run("""
                param($p)
                $r = Resolve-Path -LiteralPath $p -ErrorAction Stop | Select-Object -First 1
                if ($r.Provider.Name -eq 'PcScript' -and $r.Drive -is [PwshCommander.Bridge.PcDriveInfo]) { $r.Drive.ReadItem($r.ProviderPath) }
                """, path);
        }
        catch (MethodInvocationException ex) when (ex.InnerException is { } inner)
        {
            throw inner is RuntimeException { ErrorRecord.Exception: { } e } && e != inner ? e : inner;
        }
        if (result.Count == 0 || result[0] is null) return null;
        var text = result[0].Properties["Text"]?.Value?.ToString() ?? "";
        var language = result[0].Properties["Language"]?.Value?.ToString();
        var size = System.Text.Encoding.UTF8.GetByteCount(text);
        var truncated = text.Length > maxBytes;
        if (truncated) text = text[..Math.Max(0, maxBytes)];
        return new { path, size = (long)size, truncated, binary = false, text, language };
    }

    /// <summary>
    /// For the media viewer: a local copy of a content store's file (%TEMP%\pwshCommander\view, cached by path,
    /// size and time stamp), or null when the path is not in a content store (file system, zip: Media handles it).
    /// </summary>
    public string? StoreLocal(string path)
    {
        // Disk paths (C:\…, \\server\…) and zip entries are Media's own; a missing one is its "Not a file".
        if (Path.IsPathFullyQualified(path)) return null;
        if (ArchivePath.TrySplit(path, out _, out var inner) && inner.Length > 0) return null;
        var (_, store, storePath) = ResolveTarget(path);
        if (store is null) return null;
        using var cts = new CancellationTokenSource(StoreTimeout);
        var stat = store.Stat(storePath!, cts.Token);
        if (stat is null || stat.IsFolder) throw new InvalidOperationException("Not a file: " + path);
        var name = Path.GetFileName(storePath!.TrimEnd('\\', '/'));
        if (name.Length == 0 || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) name = "file" + Path.GetExtension(name);
        var key = $"{path}|{stat.Length}|{stat.LastWriteUtc?.Ticks ?? 0}".ToLowerInvariant();
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA1.HashData(System.Text.Encoding.UTF8.GetBytes(key)))[..16];
        var dir = Path.Combine(Path.GetTempPath(), "pwshCommander", "view", hash);
        var target = Path.Combine(dir, name);
        if (File.Exists(target)) return target;
        Directory.CreateDirectory(dir);
        var part = target + ".part";
        try
        {
            using (var src = store.OpenRead(storePath, cts.Token))
            using (var dst = File.Create(part))
                src.CopyTo(dst);
            File.Move(part, target, overwrite: true);
        }
        catch
        {
            try { File.Delete(part); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            throw;
        }
        // Downloaded content, as a browser would mark it (Mark of the Web, internet zone).
        try { File.WriteAllText(target + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n"); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        return target;
    }

    /// <summary>How long a viewer read or a folder size may take in a content store.</summary>
    private static readonly TimeSpan StoreTimeout = TimeSpan.FromMinutes(5);

    /// <summary>
    /// What a PowerShell path points to: the file-system path, or, in a content store's provider, the store and
    /// the path inside it (the provider path without the drive).
    /// </summary>
    internal (string? full, IPcContentStore? store, string? storePath) ResolveTarget(string path)
    {
        var result = Run("param($p) $r = Resolve-Path -LiteralPath $p -ErrorAction Stop | Select-Object -First 1; [pscustomobject]@{ Provider = $r.Provider.Name; ProviderPath = $r.ProviderPath }", path);
        if (result.Count == 0) return (null, null, null);
        var provider = Str(result[0].Properties["Provider"].Value);
        var pp = Str(result[0].Properties["ProviderPath"].Value);
        if (provider is not null && pp is not null && PcContentStores.TryGet(provider, out var store)) return (null, store, pp);
        return (pp, null, null);
    }

    private const string ItemTextScript = """
        param($p)
        $r = Resolve-Path -LiteralPath $p -ErrorAction Stop | Select-Object -First 1
        if ($r.Provider.Name -in 'FileSystem', 'Network') { return }
        $item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $p -Force -ErrorAction Stop
        ($item | Format-List | Out-String -Width 160).Trim("`r", "`n")
        """;

    /// <summary>
    /// F3 on an item that is not a file: its properties as Format-List text, or null for the file system (where
    /// only files are viewed).
    /// </summary>
    private string? ItemText(string path)
    {
        var r = Invoke(ps => ps.AddScript(ItemTextScript).AddArgument(path), TimeSpan.FromSeconds(10), "Reading the item's properties took over 10 s.");
        return r.Count > 0 && Str(r[0]) is { Length: > 0 } text ? text : null;
    }

    /// <summary>A store folder's size: its own answer, else the sum of a walk over the children.</summary>
    private static object StoreDirSize(IPcContentStore store, string path, string display)
    {
        using var cts = new CancellationTokenSource(StoreTimeout);
        var ct = cts.Token;
        var stat = store.Stat(path, ct);
        if (stat is null || !stat.IsFolder) throw new InvalidOperationException("Not a folder: " + display);
        long files = 0, dirs = 0, size = 0;
        void Walk(string folder)
        {
            foreach (var c in store.Children(folder, ct))
            {
                ct.ThrowIfCancellationRequested();
                var child = folder.Length == 0 ? c.Name : folder.TrimEnd('\\') + "\\" + c.Name;
                if (c.IsFolder) { dirs++; Walk(child); }
                else { files++; size += c.Length; }
            }
        }
        var total = store.FolderSize(path, ct);
        if (total is { } t) return new { size = t, files = 0L, dirs = 0L };
        Walk(path);
        return new { size, files, dirs };
    }

    /// <summary>
    /// The reply to a read: the start of a file (len -1: longer, and not known) as text (UTF-8, UTF-16, UTF-32:
    /// TextDecode), or binary = true.
    /// </summary>
    internal static object Head(string full, long len, byte[] buf, int read)
    {
        var truncated = len < 0 || len > read;
        var text = TextDecode.Text(buf.AsSpan(0, read), truncated);
        return new { path = full, size = len, truncated, binary = text is null, text };
    }

    /// <summary>
    /// Total bytes used by a folder (Space on a directory, like TC). Counts hidden and system files,
    /// does not follow junctions or symlinked folders (no double counting, no loops) and skips what it
    /// cannot read. The parallel walk of the disk usage view (FolderWalk): about 5× faster than one enumeration.
    /// The size is the files' logical length, as in the Size column.
    /// </summary>
    public object DirSize(string path)
    {
        if (ArchivePath.TrySplit(path, out var zip, out var inner) && inner.Length > 0) return Archive.DirSize(zip, inner);
        var (full, store, storePath) = ResolveTarget(path);
        if (store is not null) return StoreDirSize(store, storePath!, path);
        if (full is null || !Directory.Exists(full)) throw new InvalidOperationException("Not a folder: " + path);
        var n = FolderWalk.Measure(full);
        return new { size = n.Length, files = n.Files, dirs = n.Folders };
    }

    public void Dispose()
    {
        lock (_poolLock) _current?.Runspaces.Dispose();
    }
}

/// <summary>
/// A panel item. <c>f</c>: its cells in the PowerShell format view, only when that view was asked for, as plain text;
/// <c>fa</c>: the same cells with their SGR escape sequences ($PSStyle), '' for a cell without any, only on rows that
/// have one (#197).
/// </summary>
internal sealed record Entry(string n, bool d, long s, long m, string a,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    string[]? f = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    string[]? c = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    string[]? fa = null);
