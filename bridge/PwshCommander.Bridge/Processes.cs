// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Management.Automation;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace PwshCommander.Bridge;

/// <summary>One process of a <see cref="ProcessSnapshot"/>: what <c>Get-PcProcess</c> writes.</summary>
public sealed class PcProcess
{
    public int Id { get; internal set; }
    /// <summary>The parent in the tree: 0 for a root (its parent is gone, or started after it: a reused id).</summary>
    public int ParentId { get; internal set; }
    /// <summary>The parent id Windows recorded, valid or not.</summary>
    public int ParentProcessId { get; internal set; }
    /// <summary>The image name without ".exe".</summary>
    public string Name { get; internal set; } = "";
    public string ImageName { get; internal set; } = "";
    /// <summary>The executable's full path; empty where Windows does not tell (protected processes, another user's without elevation).</summary>
    public string Path { get; internal set; } = "";
    /// <summary>DOMAIN\name of the process's token; empty where it cannot be read.</summary>
    public string User { get; internal set; } = "";
    public int SessionId { get; internal set; }
    /// <summary>CPU use since the previous snapshot in percent of all processors; null on the first one.</summary>
    public double? Cpu { get; internal set; }
    public TimeSpan CpuTime { get; internal set; }
    public long WorkingSet { get; internal set; }
    public long PrivateBytes { get; internal set; }
    public int Threads { get; internal set; }
    public int Handles { get; internal set; }
    public ProcessPriorityClass? Priority { get; internal set; }
    public DateTime? StartTime { get; internal set; }
    /// <summary>Live children in the tree.</summary>
    public int ChildCount { get; internal set; }
    /// <summary>Only with Get-PcProcess -Detail: read from the process when asked.</summary>
    public string? CommandLine { get; internal set; }

    internal long CreateTicks;

    internal PcProcess Copy() => (PcProcess)MemberwiseClone();

    public override string ToString() => $"{Name} ({Id})";
}

/// <summary>
/// All processes at once from NtQuerySystemInformation(SystemProcessInformation): ids, parents, times, memory and
/// threads without opening any process, so protected ones show too. Only the path and the user need
/// OpenProcess; both never change, so they are looked up once per process. Snapshots are shared by every runspace
/// of this pwsh (static), which is what makes CPU % a delta between two of them, and one younger than
/// <see cref="MaxAge"/> is reused, so a panel's listing and its columns cost one.
/// </summary>
internal static class ProcessSnapshot
{
    internal static readonly TimeSpan MaxAge = TimeSpan.FromMilliseconds(500);

    private static readonly object Lock = new();
    private static IReadOnlyList<PcProcess> _last = [];
    private static long _lastAt; // Stopwatch ticks
    /// <summary>CPU time (100 ns) per (id, create time) at the last snapshot, and when (Stopwatch ticks).</summary>
    private static Dictionary<(int, long), long> _cpu = new();
    private static long _cpuAt;
    /// <summary>Path and user per (id, create time): they never change for a process.</summary>
    private static readonly Dictionary<(int, long), (string Path, string User)> Static = new();
    private static readonly Dictionary<string, string> Accounts = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// The processes now (or at most <see cref="MaxAge"/> ago), with the tree. <paramref name="fresh"/>: a new
    /// snapshot unless the last one was taken after <paramref name="fresh"/> (Stopwatch ticks).
    /// </summary>
    public static IReadOnlyList<PcProcess> Take(long fresh = 0)
    {
        lock (Lock)
        {
            var now = Stopwatch.GetTimestamp();
            if (_last.Count > 0 && Stopwatch.GetElapsedTime(_lastAt, now) < MaxAge && _lastAt >= fresh) return _last;
            var raw = Query();
            var wall = _cpuAt == 0 ? 0 : Stopwatch.GetElapsedTime(_cpuAt, now).Ticks; // 100 ns
            var cpu = new Dictionary<(int, long), long>(raw.Count);
            var seen = new HashSet<(int, long)>();
            foreach (var p in raw)
            {
                var key = (p.Id, p.CreateTicks);
                seen.Add(key);
                var used = p.CpuTime.Ticks;
                cpu[key] = used;
                if (wall > 0 && _cpu.TryGetValue(key, out var before))
                    p.Cpu = Math.Clamp((used - before) * 100.0 / (wall * (double)Environment.ProcessorCount), 0, 100);
                if (!Static.TryGetValue(key, out var st)) Static[key] = st = Lookup(p.Id);
                p.Path = st.Path;
                p.User = st.User;
            }
            foreach (var k in Static.Keys.Where(k => !seen.Contains(k)).ToList()) Static.Remove(k);
            _cpu = cpu;
            _cpuAt = now;
            BuildTree(raw);
            _last = raw;
            _lastAt = now;
            return raw;
        }
    }

    /// <summary>
    /// Sets ParentId and ChildCount: a process's parent is its recorded one only if that is alive, is not itself,
    /// and started no later than it (else the id was reused by a newer process, and it is a root).
    /// </summary>
    internal static void BuildTree(IReadOnlyList<PcProcess> list)
    {
        var byId = new Dictionary<int, PcProcess>(list.Count);
        foreach (var p in list) byId[p.Id] = p;
        foreach (var p in list)
        {
            p.ChildCount = 0;
            p.ParentId = byId.TryGetValue(p.ParentProcessId, out var parent) && parent.Id != p.Id && parent.CreateTicks <= p.CreateTicks
                ? parent.Id : 0;
        }
        foreach (var p in list)
            if (p.ParentId != 0) byId[p.ParentId].ChildCount++;
    }

    /// <summary>The command line of a running process (null when it cannot be read).</summary>
    public static string? CommandLine(int id)
    {
        var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id);
        if (h == IntPtr.Zero) return null;
        try
        {
            var size = 1024;
            for (var attempt = 0; attempt < 4; attempt++)
            {
                var buf = Marshal.AllocHGlobal(size);
                try
                {
                    var status = NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, size, out var needed);
                    if (status == STATUS_INFO_LENGTH_MISMATCH || status == STATUS_BUFFER_TOO_SMALL || status == STATUS_BUFFER_OVERFLOW)
                    {
                        size = Math.Max(needed, size * 2);
                        continue;
                    }
                    if (status != 0) return null;
                    var us = Marshal.PtrToStructure<UNICODE_STRING>(buf);
                    return us.Buffer == IntPtr.Zero ? "" : Marshal.PtrToStringUni(us.Buffer, us.Length / 2);
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            return null;
        }
        finally { CloseHandle(h); }
    }

    // ---------------------------------------------------------------- reading

    private static List<PcProcess> Query()
    {
        var size = 512 * 1024;
        for (var attempt = 0; ; attempt++)
        {
            var buf = Marshal.AllocHGlobal(size);
            try
            {
                var status = NtQuerySystemInformation(SystemProcessInformation, buf, size, out var needed);
                if (status == STATUS_INFO_LENGTH_MISMATCH && attempt < 8)
                {
                    // Processes start between the two calls: ask for some more than it said.
                    size = Math.Max(needed, size) + 64 * 1024;
                    continue;
                }
                if (status != 0) throw new InvalidOperationException($"NtQuerySystemInformation failed: 0x{status:X8}.");
                return Parse(buf);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
    }

    private static List<PcProcess> Parse(IntPtr buf)
    {
        var list = new List<PcProcess>(512);
        var offset = 0L;
        while (true)
        {
            var at = new IntPtr(buf.ToInt64() + offset);
            var spi = Marshal.PtrToStructure<SYSTEM_PROCESS_INFORMATION>(at);
            var id = (int)spi.UniqueProcessId.ToInt64();
            // Id 0 is the idle time, not a process: no image, nothing to act on.
            if (id != 0)
            {
                var image = spi.ImageName.Buffer == IntPtr.Zero ? "" : Marshal.PtrToStringUni(spi.ImageName.Buffer, spi.ImageName.Length / 2);
                if (image.Length == 0) image = id == 4 ? "System" : $"pid{id}";
                list.Add(new PcProcess
                {
                    Id = id,
                    ParentProcessId = (int)spi.InheritedFromUniqueProcessId.ToInt64(),
                    ImageName = image,
                    Name = image.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? image[..^4] : image,
                    SessionId = (int)spi.SessionId,
                    CpuTime = new TimeSpan(spi.KernelTime + spi.UserTime),
                    WorkingSet = (long)spi.WorkingSetSize.ToUInt64(),
                    PrivateBytes = (long)spi.PrivatePageCount.ToUInt64(),
                    Threads = (int)spi.NumberOfThreads,
                    Handles = (int)spi.HandleCount,
                    Priority = PriorityOf(spi.BasePriority),
                    StartTime = spi.CreateTime > 0 ? DateTime.FromFileTime(spi.CreateTime) : null,
                    CreateTicks = spi.CreateTime,
                });
            }
            if (spi.NextEntryOffset == 0) break;
            offset += spi.NextEntryOffset;
        }
        return list;
    }

    /// <summary>The priority class of a base priority (4, 6, 8, 10, 13, 24).</summary>
    private static ProcessPriorityClass? PriorityOf(int basePriority) => basePriority switch
    {
        4 => ProcessPriorityClass.Idle,
        6 => ProcessPriorityClass.BelowNormal,
        8 => ProcessPriorityClass.Normal,
        10 => ProcessPriorityClass.AboveNormal,
        13 => ProcessPriorityClass.High,
        24 => ProcessPriorityClass.RealTime,
        _ => null,
    };

    /// <summary>Path and user of a process, each empty when Windows refuses (once per process: the result is kept).</summary>
    private static (string, string) Lookup(int id)
    {
        var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id);
        if (h == IntPtr.Zero) return ("", "");
        try
        {
            var path = "";
            var sb = new char[1024];
            var len = sb.Length;
            if (QueryFullProcessImageNameW(h, 0, sb, ref len)) path = new string(sb, 0, len);
            return (path, UserOf(h));
        }
        finally { CloseHandle(h); }
    }

    private static string UserOf(IntPtr process)
    {
        if (!OpenProcessToken(process, TOKEN_QUERY, out var token)) return "";
        try
        {
            GetTokenInformation(token, TokenUser, IntPtr.Zero, 0, out var needed);
            if (needed <= 0) return "";
            var buf = Marshal.AllocHGlobal(needed);
            try
            {
                if (!GetTokenInformation(token, TokenUser, buf, needed, out _)) return "";
                // TOKEN_USER: a SID_AND_ATTRIBUTES whose first field is the SID's pointer.
                var sid = new SecurityIdentifier(Marshal.ReadIntPtr(buf));
                var key = sid.Value;
                if (Accounts.TryGetValue(key, out var name)) return name;
                try { name = sid.Translate(typeof(NTAccount)).Value; }
                catch { name = key; }
                Accounts[key] = name;
                return name;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        finally { CloseHandle(token); }
    }

    // ---------------------------------------------------------------- Win32 / NT

    private const int SystemProcessInformation = 5;
    private const int ProcessCommandLineInformation = 60;
    private const uint STATUS_INFO_LENGTH_MISMATCH = 0xC0000004, STATUS_BUFFER_TOO_SMALL = 0xC0000023, STATUS_BUFFER_OVERFLOW = 0x80000005;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint TOKEN_QUERY = 0x0008;
    private const int TokenUser = 1;

    [StructLayout(LayoutKind.Sequential)]
    private struct UNICODE_STRING
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    /// <summary>The documented start of SYSTEM_PROCESS_INFORMATION (winternl.h, with the fields it calls reserved named).</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEM_PROCESS_INFORMATION
    {
        public uint NextEntryOffset;
        public uint NumberOfThreads;
        public long WorkingSetPrivateSize;
        public uint HardFaultCount;
        public uint NumberOfThreadsHighWatermark;
        public ulong CycleTime;
        public long CreateTime;
        public long UserTime;
        public long KernelTime;
        public UNICODE_STRING ImageName;
        public int BasePriority;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
        public uint HandleCount;
        public uint SessionId;
        public UIntPtr UniqueProcessKey;
        public UIntPtr PeakVirtualSize;
        public UIntPtr VirtualSize;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
        public UIntPtr PrivatePageCount;
    }

    [DllImport("ntdll.dll")]
    private static extern uint NtQuerySystemInformation(int infoClass, IntPtr info, int length, out int returnLength);

    [DllImport("ntdll.dll")]
    private static extern uint NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr info, int length, out int returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int id);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, [Out] char[] name, ref int size);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returnLength);
}

/// <summary>
/// <c>Get-PcProcess</c>: the processes as a tree by parent, with CPU %, memory, user and path, from one native
/// snapshot (fast, also for protected processes). <c>-ChildOf 0</c> gives the roots, <c>-ChildOf n</c> the
/// children of n; <c>-Detail</c> adds the command line.
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcProcess", DefaultParameterSetName = "All")]
[OutputType(typeof(PcProcess))]
public sealed class GetPcProcessCmdlet : PSCmdlet
{
    [Parameter(Position = 0, ParameterSetName = "Id", ValueFromPipelineByPropertyName = true)]
    public int[] Id { get; set; } = [];

    /// <summary>Wildcards matched against the name (with or without ".exe").</summary>
    [Parameter(ParameterSetName = "All")]
    [SupportsWildcards]
    public string[] Name { get; set; } = [];

    /// <summary>The children of this process in the tree; 0 = the roots.</summary>
    [Parameter(ParameterSetName = "All")]
    public int? ChildOf { get; set; }

    /// <summary>Also read each process's command line (slower: it opens each one).</summary>
    [Parameter]
    public SwitchParameter Detail { get; set; }

    private IReadOnlyList<PcProcess>? _snapshot;

    protected override void BeginProcessing() => _snapshot = ProcessSnapshot.Take();

    protected override void ProcessRecord()
    {
        if (ParameterSetName != "Id") return;
        var byId = _snapshot!.ToDictionary(p => p.Id);
        // A process started since the (shared, up to 0.5 s old) snapshot: look again, now.
        if (Id.Any(id => !byId.ContainsKey(id)))
        {
            _snapshot = ProcessSnapshot.Take(Stopwatch.GetTimestamp());
            byId = _snapshot.ToDictionary(p => p.Id);
        }
        foreach (var id in Id)
        {
            if (byId.TryGetValue(id, out var p)) WriteObject(WithDetail(p, Detail));
            else
                WriteError(new ErrorRecord(new ArgumentException($"Cannot find a process with the process identifier {id}."),
                    "NoProcessFoundForGivenId", ErrorCategory.ObjectNotFound, id));
        }
    }

    protected override void EndProcessing()
    {
        if (ParameterSetName == "Id") return;
        var patterns = Name.Select(n => new WildcardPattern(n, WildcardOptions.IgnoreCase)).ToArray();
        foreach (var p in _snapshot!.OrderBy(p => p.Id))
        {
            if (ChildOf is { } parent && p.ParentId != parent) continue;
            if (patterns.Length > 0 && !patterns.Any(w => w.IsMatch(p.Name) || w.IsMatch(p.ImageName))) continue;
            WriteObject(WithDetail(p, Detail));
        }
    }

    /// <summary>A copy (snapshots are shared), with the command line when asked.</summary>
    private static PcProcess WithDetail(PcProcess p, bool detail)
    {
        var c = p.Copy();
        if (detail) c.CommandLine = ProcessSnapshot.CommandLine(p.Id);
        return c;
    }
}
