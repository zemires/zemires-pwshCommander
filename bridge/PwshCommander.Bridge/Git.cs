// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Management.Automation;
using System.Text;

namespace PwshCommander.Bridge;

// Git status (#41, plugin API 1.7; docs/design/specs/2026-12-20-git-tool-design.md §2): Get-PcGitRoot finds a
// folder's work tree without a process (a walk up to .git, cached 5 s), Get-PcGitStatus runs one `git status
// --porcelain=v2` per work tree and keeps the parsed result process-wide, so the listing pool's runspaces share it.
// The shipped Git plugin builds its column, colours and status text on both.

/// <summary>The work tree a folder is in. StatusOff: `git config pwshcommander.status false` in that repository.</summary>
public sealed record PcGitRoot(string Root, string GitDir, bool StatusOff);

/// <summary>What git says about one path: the two letters (index, work tree), as `git status --short` shows them.</summary>
public enum PcGitKind { Modified, Added, Deleted, Renamed, Copied, TypeChanged, Untracked, Ignored, Conflict }

/// <summary>An entry of `git status`. Path is relative to the root, with `\`; a folder entry (`dir/`) has IsFolder.</summary>
public sealed record PcGitItem(string Path, string FullPath, string Index, string WorkTree, string XY, PcGitKind Kind,
    string? OrigPath, bool IsFolder, bool Submodule);

/// <summary>A name's state in a folder: its own entry, or for a folder what changed under it (Aggregate).</summary>
public sealed record PcGitState(string XY, PcGitKind Kind, bool Aggregate);

public enum PcGitOperation { None, Merge, Rebase, CherryPick, Revert, Bisect }

/// <summary>One `git status` of a work tree, parsed.</summary>
public sealed class PcGitStatus
{
    public string Root { get; init; } = "";
    public string GitDir { get; init; } = "";
    /// <summary>The branch, or `(detached)`; '' before the first status (StatusOff, an error).</summary>
    public string Branch { get; init; } = "";
    /// <summary>The commit (short id), '' before the first commit.</summary>
    public string Head { get; init; } = "";
    public string? Upstream { get; init; }
    public int Ahead { get; init; }
    public int Behind { get; init; }
    public PcGitOperation Operation { get; init; }
    public PcGitItem[] Items { get; init; } = [];
    public bool StatusOff { get; init; }
    public string? Error { get; init; }
    public TimeSpan Elapsed { get; init; }
    public DateTime At { get; init; }

    private Dictionary<string, Dictionary<string, PcGitState>>? _children;
    private List<(string Folder, PcGitState State)>? _collapsed;

    /// <summary>
    /// The states of these names in a folder (all names git reports there when names is null); inside an untracked or
    /// ignored folder every name is that. Names without changes are left out.
    /// </summary>
    public Dictionary<string, PcGitState> StatesFor(string folder, IEnumerable<string>? names)
    {
        Build();
        var key = Norm(folder);
        var result = new Dictionary<string, PcGitState>(StringComparer.OrdinalIgnoreCase);
        var list = names?.Where(n => !string.IsNullOrEmpty(n)).ToList();
        if (Inside(key) is { } inherited)
        {
            foreach (var n in list ?? []) result[n] = inherited with { Aggregate = false };
            return result;
        }
        if (!_children!.TryGetValue(key, out var map)) return result;
        if (list is null) return new Dictionary<string, PcGitState>(map, StringComparer.OrdinalIgnoreCase);
        foreach (var n in list)
            if (map.TryGetValue(n, out var st)) result[n] = st;
        return result;
    }

    /// <summary>One path's state, or null when git reports nothing for it (or under it).</summary>
    public PcGitState? StateOf(string fullPath)
    {
        var p = Norm(fullPath);
        var i = p.LastIndexOf('\\');
        if (i <= 0) return null;
        return StatesFor(p[..i], [p[(i + 1)..]]).TryGetValue(p[(i + 1)..], out var st) ? st : null;
    }

    private static string Norm(string path) => path.Replace('/', '\\').TrimEnd('\\');

    /// <summary>An untracked or ignored folder (git reports it once, `dir/`) that this folder is in, or is.</summary>
    private PcGitState? Inside(string folder)
    {
        foreach (var (f, st) in _collapsed!)
            if (folder.Equals(f, StringComparison.OrdinalIgnoreCase) || folder.StartsWith(f + "\\", StringComparison.OrdinalIgnoreCase))
                return st;
        return null;
    }

    private void Build()
    {
        if (_children is not null) return;
        lock (this)
        {
            if (_children is not null) return;
            var children = new Dictionary<string, Dictionary<string, PcGitState>>(StringComparer.OrdinalIgnoreCase);
            var collapsed = new List<(string, PcGitState)>();
            var root = Norm(Root);
            foreach (var item in Items)
            {
                var own = new PcGitState(item.XY, item.Kind, false);
                if (item.IsFolder && item.Kind is PcGitKind.Untracked or PcGitKind.Ignored)
                    collapsed.Add((Norm(item.FullPath), own));
                var parts = item.Path.Split('\\', StringSplitOptions.RemoveEmptyEntries);
                var cur = root;
                for (var k = 0; k < parts.Length; k++)
                {
                    if (!children.TryGetValue(cur, out var map))
                        children[cur] = map = new Dictionary<string, PcGitState>(StringComparer.OrdinalIgnoreCase);
                    var last = k == parts.Length - 1;
                    // An ignored file does not make its folders changed.
                    if (!last && item.Kind == PcGitKind.Ignored) break;
                    var add = last ? own : new PcGitState("", item.Kind, true);
                    map[parts[k]] = map.TryGetValue(parts[k], out var had) ? Merge(had, add) : Folder(add);
                    cur += "\\" + parts[k];
                }
            }
            _collapsed = collapsed;
            _children = children;
        }
    }

    /// <summary>Rank for folders: conflict > a change > something new > ignored.</summary>
    internal static int Rank(PcGitKind k) => k switch
    {
        PcGitKind.Conflict => 4,
        PcGitKind.Added or PcGitKind.Untracked => 2,
        PcGitKind.Ignored => 1,
        _ => 3,
    };

    /// <summary>A folder's letters: UU for a conflict under it, ?? / A  when only new things, else  M.</summary>
    private static PcGitState Folder(PcGitState s) => !s.Aggregate ? s : s with
    {
        XY = s.Kind switch
        {
            PcGitKind.Conflict => "UU",
            PcGitKind.Untracked => "??",
            PcGitKind.Added => "A ",
            PcGitKind.Ignored => "",
            _ => " M",
        },
    };

    private static PcGitState Merge(PcGitState had, PcGitState add)
    {
        // The folder's own entry (it is a submodule, or renamed) stays; changes under it only raise its kind.
        if (!had.Aggregate) return Rank(add.Kind) > Rank(had.Kind) && add.Aggregate ? had with { Kind = add.Kind } : had;
        if (!add.Aggregate) return add;
        var kind = Rank(add.Kind) > Rank(had.Kind) ? add.Kind
            : Rank(add.Kind) == Rank(had.Kind) && add.Kind != had.Kind ? (Rank(had.Kind) == 2 ? PcGitKind.Added : had.Kind)
            : had.Kind;
        return Folder(new PcGitState("", kind, true));
    }
}

/// <summary>`git status --porcelain=v2 -z --branch` output → a PcGitStatus (pure).</summary>
public static class GitStatusParser
{
    public static PcGitStatus Parse(byte[] output, string root, string gitDir = "") =>
        Parse(Encoding.UTF8.GetString(output), root, gitDir);

    public static PcGitStatus Parse(string output, string root, string gitDir = "")
    {
        root = root.TrimEnd('\\', '/');
        var records = output.Split('\0');
        string branch = "", head = "";
        string? upstream = null;
        int ahead = 0, behind = 0;
        var items = new List<PcGitItem>();
        for (var r = 0; r < records.Length; r++)
        {
            var rec = records[r];
            if (rec.Length < 2) continue;
            switch (rec[0])
            {
                case '#':
                    var h = rec.Split(' ', 3);
                    if (h.Length < 3) break;
                    switch (h[1])
                    {
                        case "branch.oid": head = h[2] == "(initial)" ? "" : h[2][..Math.Min(h[2].Length, 7)]; break;
                        case "branch.head": branch = h[2]; break;
                        case "branch.upstream": upstream = h[2]; break;
                        case "branch.ab":
                            foreach (var part in h[2].Split(' '))
                            {
                                if (part.Length < 2 || !int.TryParse(part[1..], out var n)) continue;
                                if (part[0] == '+') ahead = n;
                                else if (part[0] == '-') behind = n;
                            }
                            break;
                    }
                    break;
                case '1':
                {
                    var f = rec.Split(' ', 9);
                    if (f.Length == 9) items.Add(Item(root, f[8], f[1], f[2], null, conflict: false));
                    break;
                }
                case '2':
                {
                    var f = rec.Split(' ', 10);
                    // With -z the original path is the next record.
                    var orig = r + 1 < records.Length ? records[++r] : null;
                    if (f.Length == 10) items.Add(Item(root, f[9], f[1], f[2], orig, conflict: false));
                    break;
                }
                case 'u':
                {
                    var f = rec.Split(' ', 11);
                    if (f.Length == 11) items.Add(Item(root, f[10], f[1], f[2], null, conflict: true));
                    break;
                }
                case '?':
                case '!':
                    if (rec[1] == ' ') items.Add(Item(root, rec[2..], rec[0] == '?' ? "??" : "!!", "N...", null, conflict: false));
                    break;
            }
        }
        return new PcGitStatus
        {
            Root = root,
            GitDir = gitDir,
            Branch = branch,
            Head = head,
            Upstream = upstream,
            Ahead = ahead,
            Behind = behind,
            Items = items.ToArray(),
            At = DateTime.Now,
        };
    }

    private static PcGitItem Item(string root, string path, string xy, string sub, string? orig, bool conflict)
    {
        var folder = path.EndsWith('/');
        var rel = path.TrimEnd('/').Replace('/', '\\');
        var x = xy.Length > 0 ? xy[0] : '.';
        var y = xy.Length > 1 ? xy[1] : '.';
        var kind = conflict ? PcGitKind.Conflict
            : xy == "??" ? PcGitKind.Untracked
            : xy == "!!" ? PcGitKind.Ignored
            : KindOf(x, y);
        string Letter(char c) => c == '.' ? " " : c.ToString();
        var letters = xy is "??" or "!!" ? xy : Letter(x) + Letter(y);
        return new PcGitItem(rel, root + "\\" + rel, xy is "??" or "!!" ? xy[..1] : Letter(x), xy is "??" or "!!" ? xy[..1] : Letter(y),
            kind == PcGitKind.Ignored ? "" : letters, kind, orig?.Replace('/', '\\'), folder, sub.StartsWith('S'));
    }

    internal static PcGitKind KindOf(char x, char y)
    {
        bool Has(char c) => x == c || y == c;
        if (Has('R')) return PcGitKind.Renamed;
        if (Has('C')) return PcGitKind.Copied;
        if (Has('A')) return PcGitKind.Added;
        if (Has('D')) return PcGitKind.Deleted;
        if (Has('T')) return PcGitKind.TypeChanged;
        return PcGitKind.Modified;
    }
}

/// <summary>Finding work trees and running `git status`, cached for the process.</summary>
public static class GitRepos
{
    public static TimeSpan RootCache = TimeSpan.FromSeconds(5);
    private static readonly ConcurrentDictionary<string, (PcGitRoot? Root, DateTime At)> Roots = new(StringComparer.OrdinalIgnoreCase);
    private static readonly ConcurrentDictionary<string, StatusEntry> Statuses = new(StringComparer.OrdinalIgnoreCase);
    private static string? _git;
    private static bool _gitLooked;

    private sealed class StatusEntry
    {
        public PcGitStatus? Last;
        public Task<PcGitStatus>? Running;
    }

    /// <summary>The work tree a folder is in, or null (also inside .git). No process; cached 5 s, misses too.</summary>
    public static PcGitRoot? FindRoot(string folder)
    {
        if (string.IsNullOrEmpty(folder)) return null;
        folder = folder.TrimEnd('\\', '/');
        if (folder.EndsWith(':')) folder += "\\";
        if (Roots.TryGetValue(folder, out var hit) && DateTime.UtcNow - hit.At < RootCache) return hit.Root;
        PcGitRoot? found = null;
        try { found = Walk(folder); } catch (Exception) { }
        if (Roots.Count > 4096) Roots.Clear();
        Roots[folder] = (found, DateTime.UtcNow);
        return found;
    }

    private static PcGitRoot? Walk(string folder)
    {
        for (var dir = new DirectoryInfo(folder); dir is not null; dir = dir.Parent)
        {
            if (dir.Name.Equals(".git", StringComparison.OrdinalIgnoreCase)) return null;
            var dotGit = System.IO.Path.Combine(dir.FullName, ".git");
            string? gitDir = null;
            if (Directory.Exists(dotGit)) gitDir = dotGit;
            else if (File.Exists(dotGit))
            {
                // A worktree or submodule: "gitdir: <path>", relative to the work tree.
                var line = File.ReadLines(dotGit).FirstOrDefault() ?? "";
                if (!line.StartsWith("gitdir:", StringComparison.OrdinalIgnoreCase)) continue;
                var p = line[7..].Trim().Replace('/', '\\');
                gitDir = System.IO.Path.GetFullPath(System.IO.Path.IsPathRooted(p) ? p : System.IO.Path.Combine(dir.FullName, p));
            }
            if (gitDir is null) continue;
            return new PcGitRoot(dir.FullName.TrimEnd('\\'), gitDir, StatusOff(gitDir));
        }
        return null;
    }

    /// <summary>`[pwshcommander] status = false` in the repository's config (the common one for a worktree).</summary>
    internal static bool StatusOff(string gitDir)
    {
        var common = gitDir;
        var commonFile = System.IO.Path.Combine(gitDir, "commondir");
        if (File.Exists(commonFile))
        {
            var c = File.ReadAllText(commonFile).Trim().Replace('/', '\\');
            if (c.Length > 0) common = System.IO.Path.GetFullPath(System.IO.Path.IsPathRooted(c) ? c : System.IO.Path.Combine(gitDir, c));
        }
        var config = System.IO.Path.Combine(common, "config");
        return File.Exists(config) && ConfigSaysOff(File.ReadAllText(config));
    }

    /// <summary>Reads only the [pwshcommander] section's status key (includes are not followed).</summary>
    internal static bool ConfigSaysOff(string text)
    {
        var inSection = false;
        var off = false;
        foreach (var raw in text.Split('\n'))
        {
            var line = raw.Trim();
            if (line.Length == 0 || line[0] is '#' or ';') continue;
            if (line[0] == '[')
            {
                var end = line.IndexOf(']');
                inSection = end > 0 && line[1..end].Trim().Equals("pwshcommander", StringComparison.OrdinalIgnoreCase);
                line = end > 0 ? line[(end + 1)..].Trim() : "";
                if (line.Length == 0) continue;
            }
            if (!inSection) continue;
            var eq = line.IndexOf('=');
            var key = (eq < 0 ? line : line[..eq]).Trim();
            if (!key.Equals("status", StringComparison.OrdinalIgnoreCase)) continue;
            var value = eq < 0 ? "true" : line[(eq + 1)..].Split('#', ';')[0].Trim().Trim('"');
            off = value.ToLowerInvariant() is "false" or "no" or "off" or "0";
        }
        return off;
    }

    /// <summary>git.exe: PWSHCMD_GIT, else the first on PATH (looked up once per process).</summary>
    public static string? GitExe()
    {
        var env = Environment.GetEnvironmentVariable("PWSHCMD_GIT");
        if (!string.IsNullOrWhiteSpace(env)) return env;
        if (_gitLooked) return _git;
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var p = System.IO.Path.Combine(dir.Trim().Trim('"'), "git.exe");
                if (File.Exists(p)) { _git = p; break; }
            }
            catch (ArgumentException) { }
        }
        _gitLooked = true;
        return _git;
    }

    private static TimeSpan Timeout()
    {
        var s = Environment.GetEnvironmentVariable("PWSHCMD_GIT_TIMEOUT");
        return int.TryParse(s, out var ms) && ms > 0 ? TimeSpan.FromMilliseconds(ms) : TimeSpan.FromSeconds(10);
    }

    /// <summary>The status of the work tree of root: a result younger than maxAge, or a new run (one per root at a time).</summary>
    public static PcGitStatus Status(PcGitRoot root, TimeSpan maxAge, bool refresh, bool ignored)
    {
        if (root.StatusOff)
            return new PcGitStatus { Root = root.Root, GitDir = root.GitDir, StatusOff = true, Operation = OperationOf(root.GitDir), At = DateTime.Now };
        var entry = Statuses.GetOrAdd(root.Root + (ignored ? "|i" : "|n"), _ => new StatusEntry());
        Task<PcGitStatus> task;
        lock (entry)
        {
            if (!refresh && entry.Last is { } last && entry.Running is null && DateTime.Now - last.At < maxAge) return last;
            if (entry.Running is null)
            {
                var run = Task.Run(() => Run(root, ignored));
                entry.Running = run.ContinueWith(t =>
                {
                    var result = t.IsCompletedSuccessfully ? t.Result
                        : new PcGitStatus { Root = root.Root, GitDir = root.GitDir, Error = t.Exception?.GetBaseException().Message, At = DateTime.Now };
                    lock (entry)
                    {
                        entry.Last = result;
                        entry.Running = null;
                    }
                    return result;
                }, TaskScheduler.Default);
            }
            task = entry.Running;
        }
        return task.GetAwaiter().GetResult();
    }

    /// <summary>Forgets the cached roots and statuses (tests, and after a command changed the repository).</summary>
    public static void Clear()
    {
        Roots.Clear();
        Statuses.Clear();
    }

    internal static PcGitOperation OperationOf(string gitDir)
    {
        bool F(string n) => File.Exists(System.IO.Path.Combine(gitDir, n));
        bool D(string n) => Directory.Exists(System.IO.Path.Combine(gitDir, n));
        try
        {
            if (D("rebase-merge") || D("rebase-apply")) return PcGitOperation.Rebase;
            if (F("MERGE_HEAD")) return PcGitOperation.Merge;
            if (F("CHERRY_PICK_HEAD")) return PcGitOperation.CherryPick;
            if (F("REVERT_HEAD")) return PcGitOperation.Revert;
            if (F("BISECT_LOG")) return PcGitOperation.Bisect;
        }
        catch (Exception) { }
        return PcGitOperation.None;
    }

    private static PcGitStatus Run(PcGitRoot root, bool ignored)
    {
        var watch = Stopwatch.StartNew();
        PcGitStatus Failed(string message) => new()
        {
            Root = root.Root, GitDir = root.GitDir, Error = message, Elapsed = watch.Elapsed, At = DateTime.Now,
            Operation = OperationOf(root.GitDir),
        };
        var git = GitExe();
        if (git is null) return Failed("git was not found: install Git (winget install Git.Git), then reload the plugins.");
        var start = new ProcessStartInfo(git)
        {
            WorkingDirectory = root.Root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var a in new[]
        {
            "--no-optional-locks", "-c", "core.quotepath=off", "-c", "color.status=false", "status", "--porcelain=v2", "-z",
            "--branch", "--untracked-files=normal",
        }) start.ArgumentList.Add(a);
        if (ignored) start.ArgumentList.Add("--ignored=traditional");
        start.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        start.Environment["GIT_TERMINAL_PROMPT"] = "0";
        using var p = Process.Start(start);
        if (p is null) return Failed("git did not start.");
        p.StandardInput.Close();
        var output = new MemoryStream();
        var copy = p.StandardOutput.BaseStream.CopyToAsync(output);
        var err = p.StandardError.ReadToEndAsync();
        if (!p.WaitForExit(Timeout()))
        {
            try { p.Kill(entireProcessTree: true); } catch (Exception) { }
            return Failed($"git status took longer than {Timeout().TotalSeconds:0} s in {root.Root}; turn it off for this repository with: git config pwshcommander.status false");
        }
        try { Task.WaitAll([copy, err], TimeSpan.FromSeconds(5)); } catch (AggregateException) { }
        if (p.ExitCode != 0)
        {
            var text = err.IsCompletedSuccessfully ? err.Result.Trim() : "";
            if (text.Contains("dubious ownership", StringComparison.OrdinalIgnoreCase))
                return Failed($"Git refuses this repository (owned by another user). Trust it with: git config --global --add safe.directory '{root.Root.Replace('\\', '/')}'");
            return Failed(text.Length > 0 ? text.Split('\n')[0].Trim() : $"git status failed (exit code {p.ExitCode}).");
        }
        var parsed = GitStatusParser.Parse(output.ToArray(), root.Root, root.GitDir);
        return new PcGitStatus
        {
            Root = root.Root,
            GitDir = root.GitDir,
            Branch = parsed.Branch,
            Head = parsed.Head,
            Upstream = parsed.Upstream,
            Ahead = parsed.Ahead,
            Behind = parsed.Behind,
            Items = parsed.Items,
            Operation = OperationOf(root.GitDir),
            Elapsed = watch.Elapsed,
            At = DateTime.Now,
        };
    }
}

internal static class GitPaths
{
    /// <summary>The folder a cmdlet means: -LiteralPath as a file-system path, else the current file-system location.</summary>
    public static string? Folder(PSCmdlet cmdlet, string? literal)
    {
        if (string.IsNullOrEmpty(literal)) return cmdlet.SessionState.Path.CurrentFileSystemLocation.ProviderPath;
        var p = cmdlet.SessionState.Path.GetUnresolvedProviderPathFromPSPath(literal, out var provider, out _);
        if (provider.Name != "FileSystem") return null;
        // A file: its folder.
        return File.Exists(p) ? System.IO.Path.GetDirectoryName(p) : p;
    }
}

/// <summary>Get-PcGitRoot: the Git work tree a folder is in (no process).</summary>
[Cmdlet(VerbsCommon.Get, "PcGitRoot")]
[OutputType(typeof(PcGitRoot))]
public sealed class GetPcGitRootCmdlet : PSCmdlet
{
    [Parameter(Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName")]
    public string? LiteralPath { get; set; }

    protected override void ProcessRecord()
    {
        if (GitPaths.Folder(this, LiteralPath) is { } folder && GitRepos.FindRoot(folder) is { } root) WriteObject(root);
    }
}

/// <summary>Get-PcGitStatus: `git status` of the work tree a folder is in, parsed and cached for the process.</summary>
[Cmdlet(VerbsCommon.Get, "PcGitStatus")]
[OutputType(typeof(PcGitStatus))]
public sealed class GetPcGitStatusCmdlet : PSCmdlet
{
    [Parameter(Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName")]
    public string? LiteralPath { get; set; }

    /// <summary>A result at most this old (ms) is reused; default 1500.</summary>
    [Parameter]
    [ValidateRange(0, 600000)]
    public int MaxAge { get; set; } = 1500;

    [Parameter]
    public SwitchParameter Refresh { get; set; }

    /// <summary>Leave out ignored files and folders (`--ignored` is not passed).</summary>
    [Parameter]
    public SwitchParameter NoIgnored { get; set; }

    protected override void ProcessRecord()
    {
        if (GitPaths.Folder(this, LiteralPath) is not { } folder || GitRepos.FindRoot(folder) is not { } root) return;
        WriteObject(GitRepos.Status(root, TimeSpan.FromMilliseconds(MaxAge), Refresh, !NoIgnored));
    }
}
