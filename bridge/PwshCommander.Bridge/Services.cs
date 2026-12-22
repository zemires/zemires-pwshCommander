// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;
using System.Management.Automation;
using System.Runtime.InteropServices;

namespace PwshCommander.Bridge;

/// <summary>A service's state, with the values and names of <c>ServiceControllerStatus</c>.</summary>
public enum PcServiceStatus
{
    Stopped = 1,
    StartPending = 2,
    StopPending = 3,
    Running = 4,
    ContinuePending = 5,
    PausePending = 6,
    Paused = 7,
}

/// <summary>
/// How a service starts, with the values and names of <c>Set-Service -StartupType</c> (Boot and System are
/// drivers').
/// </summary>
public enum PcServiceStartType
{
    Boot = 0,
    System = 1,
    Automatic = 2,
    Manual = 3,
    Disabled = 4,
    AutomaticDelayedStart = 10,
}

/// <summary>A service's kind (SERVICE_* type flags).</summary>
[Flags]
public enum PcServiceType
{
    KernelDriver = 0x1,
    FileSystemDriver = 0x2,
    Win32OwnProcess = 0x10,
    Win32ShareProcess = 0x20,
    UserService = 0x40,
    UserServiceInstance = 0x80,
    InteractiveProcess = 0x100,
    PackageService = 0x200,
}

/// <summary>One service of a <see cref="ServiceSnapshot"/>: what <c>Get-PcService</c> writes.</summary>
public sealed class PcService
{
    public string Name { get; internal set; } = "";
    public string DisplayName { get; internal set; } = "";
    public PcServiceStatus Status { get; internal set; }
    /// <summary>Null where Windows refuses to tell (a service whose configuration this account may not read).</summary>
    public PcServiceStartType? StartType { get; internal set; }
    /// <summary>The account it runs as (LocalSystem, NT AUTHORITY\LocalService, .\me…); empty where unknown.</summary>
    public string UserName { get; internal set; } = "";
    /// <summary>The process it runs in; 0 when it is not running.</summary>
    public int ProcessId { get; internal set; }
    public PcServiceType ServiceType { get; internal set; }
    public bool CanStop { get; internal set; }
    public bool CanPauseAndContinue { get; internal set; }
    public string BinaryPathName { get; internal set; } = "";
    /// <summary>The services it needs (names; load order groups left out).</summary>
    public string[] RequiredServices { get; internal set; } = [];
    /// <summary>The services that need it, directly.</summary>
    public string[] DependentServices { get; internal set; } = [];
    /// <summary>Only with Get-PcService -Detail.</summary>
    public string? Description { get; internal set; }

    internal PcService Copy()
    {
        var c = (PcService)MemberwiseClone();
        c.RequiredServices = [.. RequiredServices];
        c.DependentServices = [.. DependentServices];
        return c;
    }

    public override string ToString() => Name;
}

/// <summary>
/// All services at once: names, display names, states and processes from one EnumServicesStatusEx, start type,
/// account, binary and dependencies from each one's QueryServiceConfig. Snapshots are shared by every runspace of
/// this pwsh (static); one younger than <see cref="MaxAge"/> is reused.
/// </summary>
internal static class ServiceSnapshot
{
    /// <summary>Short: a panel re-lists right after a command started or stopped a service, and should see it.</summary>
    internal static readonly TimeSpan MaxAge = TimeSpan.FromMilliseconds(300);

    private static readonly object Lock = new();
    private static IReadOnlyList<PcService> _last = [];
    private static long _lastAt; // Stopwatch ticks

    /// <summary>The services now (or at most <see cref="MaxAge"/> ago); <paramref name="fresh"/>: not older than that (Stopwatch ticks).</summary>
    public static IReadOnlyList<PcService> Take(long fresh = 0)
    {
        lock (Lock)
        {
            var now = Stopwatch.GetTimestamp();
            if (_last.Count > 0 && Stopwatch.GetElapsedTime(_lastAt, now) < MaxAge && _lastAt >= fresh) return _last;
            var scm = OpenSCManagerW(null, null, SC_MANAGER_CONNECT | SC_MANAGER_ENUMERATE_SERVICE);
            if (scm == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                var list = Enumerate(scm);
                foreach (var s in list) ReadConfig(scm, s);
                LinkDependents(list);
                _last = list;
                _lastAt = now;
                return list;
            }
            finally { CloseServiceHandle(scm); }
        }
    }

    /// <summary>The description of a service (null when it has none or cannot be read).</summary>
    public static string? Description(string name)
    {
        var scm = OpenSCManagerW(null, null, SC_MANAGER_CONNECT);
        if (scm == IntPtr.Zero) return null;
        try
        {
            var h = OpenServiceW(scm, name, SERVICE_QUERY_CONFIG);
            if (h == IntPtr.Zero) return null;
            try
            {
                var buf = Config2(h, SERVICE_CONFIG_DESCRIPTION);
                if (buf == IntPtr.Zero) return null;
                try
                {
                    var p = Marshal.ReadIntPtr(buf);
                    return p == IntPtr.Zero ? null : Marshal.PtrToStringUni(p);
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            finally { CloseServiceHandle(h); }
        }
        finally { CloseServiceHandle(scm); }
    }

    /// <summary>Fills DependentServices from everyone's RequiredServices (case-insensitive, as service names are).</summary>
    internal static void LinkDependents(IReadOnlyList<PcService> list)
    {
        var byName = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var s in list)
            foreach (var r in s.RequiredServices)
            {
                if (!byName.TryGetValue(r, out var deps)) byName[r] = deps = [];
                deps.Add(s.Name);
            }
        foreach (var s in list)
            s.DependentServices = byName.TryGetValue(s.Name, out var deps) ? [.. deps.Order(StringComparer.OrdinalIgnoreCase)] : [];
    }

    /// <summary>The names in a REG_MULTI_SZ-style list (lpDependencies), groups ("+name") left out.</summary>
    internal static string[] ParseDependencies(string? multi) =>
        multi is null ? [] : multi.Split('\0', StringSplitOptions.RemoveEmptyEntries).Where(d => d[0] != SC_GROUP_IDENTIFIER).ToArray();

    // ---------------------------------------------------------------- reading

    private static List<PcService> Enumerate(IntPtr scm)
    {
        var list = new List<PcService>(400);
        var resume = 0u;
        var size = 128 * 1024;
        while (true)
        {
            var buf = Marshal.AllocHGlobal(size);
            try
            {
                var ok = EnumServicesStatusExW(scm, SC_ENUM_PROCESS_INFO, SERVICE_WIN32, SERVICE_STATE_ALL, buf, size,
                    out var needed, out var count, ref resume, null);
                var err = ok ? 0 : Marshal.GetLastWin32Error();
                if (!ok && err != ERROR_MORE_DATA) throw new System.ComponentModel.Win32Exception(err);
                var entry = Marshal.SizeOf<ENUM_SERVICE_STATUS_PROCESSW>();
                for (var i = 0; i < count; i++)
                {
                    var e = Marshal.PtrToStructure<ENUM_SERVICE_STATUS_PROCESSW>(new IntPtr(buf.ToInt64() + (long)i * entry));
                    var st = e.ServiceStatusProcess;
                    list.Add(new PcService
                    {
                        Name = Marshal.PtrToStringUni(e.lpServiceName) ?? "",
                        DisplayName = Marshal.PtrToStringUni(e.lpDisplayName) ?? "",
                        Status = (PcServiceStatus)st.dwCurrentState,
                        ServiceType = (PcServiceType)st.dwServiceType,
                        ProcessId = (int)st.dwProcessId,
                        CanStop = (st.dwControlsAccepted & SERVICE_ACCEPT_STOP) != 0,
                        CanPauseAndContinue = (st.dwControlsAccepted & SERVICE_ACCEPT_PAUSE_CONTINUE) != 0,
                    });
                }
                if (ok) return list;
                // More: the next call goes on from resume; give it room for what it said is left.
                size = Math.Max(size, needed + 4096);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
    }

    /// <summary>Start type, account, binary and dependencies; left as they are where the service cannot be opened.</summary>
    private static void ReadConfig(IntPtr scm, PcService s)
    {
        var h = OpenServiceW(scm, s.Name, SERVICE_QUERY_CONFIG);
        if (h == IntPtr.Zero) return;
        try
        {
            var size = 2048;
            for (var attempt = 0; attempt < 3; attempt++)
            {
                var buf = Marshal.AllocHGlobal(size);
                try
                {
                    if (!QueryServiceConfigW(h, buf, size, out var needed))
                    {
                        if (Marshal.GetLastWin32Error() == ERROR_INSUFFICIENT_BUFFER) { size = needed; continue; }
                        return;
                    }
                    var c = Marshal.PtrToStructure<QUERY_SERVICE_CONFIGW>(buf);
                    var start = (PcServiceStartType)c.dwStartType;
                    if (start == PcServiceStartType.Automatic && DelayedAutoStart(h)) start = PcServiceStartType.AutomaticDelayedStart;
                    s.StartType = start;
                    s.UserName = Marshal.PtrToStringUni(c.lpServiceStartName) ?? "";
                    s.BinaryPathName = Marshal.PtrToStringUni(c.lpBinaryPathName) ?? "";
                    s.RequiredServices = ParseDependencies(ReadMultiString(c.lpDependencies));
                    return;
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
        }
        finally { CloseServiceHandle(h); }
    }

    private static bool DelayedAutoStart(IntPtr service)
    {
        var buf = Config2(service, SERVICE_CONFIG_DELAYED_AUTO_START_INFO);
        if (buf == IntPtr.Zero) return false;
        try { return Marshal.ReadInt32(buf) != 0; }
        finally { Marshal.FreeHGlobal(buf); }
    }

    /// <summary>QueryServiceConfig2 into a buffer the caller frees; IntPtr.Zero when it fails.</summary>
    private static IntPtr Config2(IntPtr service, uint level)
    {
        QueryServiceConfig2W(service, level, IntPtr.Zero, 0, out var needed);
        if (needed <= 0) return IntPtr.Zero;
        var buf = Marshal.AllocHGlobal(needed);
        if (QueryServiceConfig2W(service, level, buf, needed, out _)) return buf;
        Marshal.FreeHGlobal(buf);
        return IntPtr.Zero;
    }

    /// <summary>A double-NUL-terminated string list as one string with NUL separators (null for none).</summary>
    private static string? ReadMultiString(IntPtr p)
    {
        if (p == IntPtr.Zero) return null;
        var parts = new List<string>();
        while (true)
        {
            var s = Marshal.PtrToStringUni(p);
            if (string.IsNullOrEmpty(s)) break;
            parts.Add(s);
            p = new IntPtr(p.ToInt64() + (s.Length + 1) * 2);
        }
        return string.Join('\0', parts);
    }

    // ---------------------------------------------------------------- Win32

    private const uint SC_MANAGER_CONNECT = 0x0001, SC_MANAGER_ENUMERATE_SERVICE = 0x0004;
    private const uint SERVICE_QUERY_CONFIG = 0x0001;
    private const int SC_ENUM_PROCESS_INFO = 0;
    private const uint SERVICE_WIN32 = 0x30, SERVICE_STATE_ALL = 3;
    private const uint SERVICE_ACCEPT_STOP = 0x1, SERVICE_ACCEPT_PAUSE_CONTINUE = 0x2;
    private const uint SERVICE_CONFIG_DESCRIPTION = 1, SERVICE_CONFIG_DELAYED_AUTO_START_INFO = 3;
    private const int ERROR_INSUFFICIENT_BUFFER = 122, ERROR_MORE_DATA = 234;
    private const char SC_GROUP_IDENTIFIER = '+';

    [StructLayout(LayoutKind.Sequential)]
    private struct SERVICE_STATUS_PROCESS
    {
        public uint dwServiceType;
        public uint dwCurrentState;
        public uint dwControlsAccepted;
        public uint dwWin32ExitCode;
        public uint dwServiceSpecificExitCode;
        public uint dwCheckPoint;
        public uint dwWaitHint;
        public uint dwProcessId;
        public uint dwServiceFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ENUM_SERVICE_STATUS_PROCESSW
    {
        public IntPtr lpServiceName;
        public IntPtr lpDisplayName;
        public SERVICE_STATUS_PROCESS ServiceStatusProcess;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct QUERY_SERVICE_CONFIGW
    {
        public uint dwServiceType;
        public uint dwStartType;
        public uint dwErrorControl;
        public IntPtr lpBinaryPathName;
        public IntPtr lpLoadOrderGroup;
        public uint dwTagId;
        public IntPtr lpDependencies;
        public IntPtr lpServiceStartName;
        public IntPtr lpDisplayName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenSCManagerW(string? machine, string? database, uint access);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenServiceW(IntPtr scm, string name, uint access);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CloseServiceHandle(IntPtr handle);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EnumServicesStatusExW(IntPtr scm, int infoLevel, uint serviceType, uint serviceState,
        IntPtr services, int size, out int needed, out int returned, ref uint resume, string? group);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryServiceConfigW(IntPtr service, IntPtr config, int size, out int needed);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryServiceConfig2W(IntPtr service, uint level, IntPtr buffer, int size, out int needed);
}

/// <summary>
/// <c>Get-PcService</c>: the services with state, start type, account, process and dependencies, from one fast
/// snapshot shared by every runspace. <c>-Detail</c> adds the description.
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcService")]
[OutputType(typeof(PcService))]
public sealed class GetPcServiceCmdlet : PSCmdlet
{
    /// <summary>Service names (wildcards). A name without wildcards that matches nothing is an error.</summary>
    [Parameter(Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("ServiceName")]
    [SupportsWildcards]
    public string[] Name { get; set; } = [];

    /// <summary>Display names (wildcards).</summary>
    [Parameter]
    [SupportsWildcards]
    public string[] DisplayName { get; set; } = [];

    /// <summary>Also read each service's description (slower: one more call per service).</summary>
    [Parameter]
    public SwitchParameter Detail { get; set; }

    private IReadOnlyList<PcService>? _snapshot;
    private bool _byName;

    protected override void BeginProcessing() => _snapshot = ServiceSnapshot.Take();

    protected override void ProcessRecord()
    {
        if (Name.Length == 0) return;
        _byName = true;
        foreach (var arg in Name)
        {
            var n = arg;
            if (WildcardPattern.ContainsWildcardCharacters(n))
            {
                var w = new WildcardPattern(n, WildcardOptions.IgnoreCase);
                foreach (var s in _snapshot!.Where(s => w.IsMatch(s.Name) && MatchesDisplay(s)).OrderBy(s => s.Name, StringComparer.OrdinalIgnoreCase))
                    WriteObject(Out(s));
                continue;
            }
            // A literal name may come escaped ([WildcardPattern]::Escape): a[1] as a`[1`].
            n = WildcardPattern.Unescape(n);
            var hit = Find(n);
            // One installed since the (shared, up to 0.3 s old) snapshot: look again, now.
            if (hit is null)
            {
                _snapshot = ServiceSnapshot.Take(Stopwatch.GetTimestamp());
                hit = Find(n);
            }
            if (hit is null)
                WriteError(new ErrorRecord(new ArgumentException($"Cannot find any service with service name '{n}'."),
                    "NoServiceFoundForGivenName", ErrorCategory.ObjectNotFound, n));
            else if (MatchesDisplay(hit)) WriteObject(Out(hit));
        }
    }

    protected override void EndProcessing()
    {
        if (_byName) return;
        foreach (var s in _snapshot!.Where(MatchesDisplay).OrderBy(s => s.Name, StringComparer.OrdinalIgnoreCase))
            WriteObject(Out(s));
    }

    private PcService? Find(string name) =>
        _snapshot!.FirstOrDefault(s => string.Equals(s.Name, name, StringComparison.OrdinalIgnoreCase));

    private bool MatchesDisplay(PcService s) =>
        DisplayName.Length == 0 || DisplayName.Any(d => new WildcardPattern(d, WildcardOptions.IgnoreCase).IsMatch(s.DisplayName));

    /// <summary>A copy (snapshots are shared), with the description when asked.</summary>
    private PcService Out(PcService s)
    {
        var c = s.Copy();
        if (Detail) c.Description = ServiceSnapshot.Description(s.Name);
        return c;
    }
}
