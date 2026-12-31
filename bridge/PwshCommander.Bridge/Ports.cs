// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Buffers.Binary;
using System.Diagnostics;
using System.Management.Automation;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;

namespace PwshCommander.Bridge;

public enum PcPortProtocol
{
    Tcp,
    Udp,
}

/// <summary>One TCP or UDP socket with its owning process: what <c>Get-PcPort</c> writes.</summary>
public sealed class PcPort
{
    public PcPortProtocol Protocol { get; internal set; }
    /// <summary>InterNetwork or InterNetworkV6 (Windows lists the IPv4 client of a dual-stack socket as InterNetwork).</summary>
    public AddressFamily AddressFamily { get; internal set; }
    public string LocalAddress { get; internal set; } = "";
    public int LocalPort { get; internal set; }
    /// <summary>Empty for a listener and for UDP.</summary>
    public string RemoteAddress { get; internal set; } = "";
    public int RemotePort { get; internal set; }
    /// <summary>Null for UDP, which has no connections.</summary>
    public TcpState? State { get; internal set; }
    /// <summary>0 for a closed connection Windows still remembers (TimeWait).</summary>
    public int ProcessId { get; internal set; }
    /// <summary>Without ".exe"; empty when the process has exited.</summary>
    public string ProcessName { get; internal set; } = "";
    /// <summary>The executable; empty where Windows does not tell.</summary>
    public string Path { get; internal set; } = "";
    public string User { get; internal set; } = "";
    /// <summary>The running services the process hosts (names).</summary>
    public string[] Services { get; internal set; } = [];

    public override string ToString() => $"{Protocol} {LocalPort} {ProcessName} ({ProcessId})";
}

/// <summary>
/// The sockets of this computer from GetExtendedTcpTable and GetExtendedUdpTable: a few milliseconds and no
/// elevation, where Get-NetTCPConnection takes a second. Not cached, so a listing right after a kill is true.
/// </summary>
internal static class PortTable
{
    /// <summary>How long the services by process are kept while no new process owns a socket.</summary>
    private static readonly TimeSpan ServicesAge = TimeSpan.FromSeconds(30);

    private static readonly object Lock = new();
    private static Dictionary<int, string[]> _services = new();
    private static readonly HashSet<(int, long)> ServicesFor = new();
    private static long _servicesAt; // Stopwatch ticks

    /// <summary>Every socket, by local port, without its process's name and services (<see cref="AddOwners"/>).</summary>
    public static List<PcPort> Read()
    {
        var list = new List<PcPort>(512);
        ReadTable(list, tcp: true, AF_INET);
        ReadTable(list, tcp: true, AF_INET6);
        ReadTable(list, tcp: false, AF_INET);
        ReadTable(list, tcp: false, AF_INET6);
        return [.. list.OrderBy(p => p.LocalPort).ThenBy(p => p.Protocol).ThenBy(p => p.ProcessId).ThenBy(p => p.RemotePort)];
    }

    /// <summary>Fills in name, path, user and services of the owning processes.</summary>
    public static void AddOwners(IReadOnlyList<PcPort> ports)
    {
        var ids = ports.Select(p => p.ProcessId).Where(id => id != 0).ToHashSet();
        if (ids.Count == 0) return;
        var byId = ProcessSnapshot.Take().ToDictionary(p => p.Id);
        // One started since the (shared, up to 0.5 s old) snapshot: look again, now.
        if (ids.Any(id => !byId.ContainsKey(id))) byId = ProcessSnapshot.Take(Stopwatch.GetTimestamp()).ToDictionary(p => p.Id);
        var owners = ids.Where(byId.ContainsKey).Select(id => (id, byId[id].CreateTicks)).ToList();
        var services = ServicesOf(owners);
        foreach (var p in ports)
        {
            // Windows keeps the id of an owner that exited while a child inherited the socket: no name then.
            if (!byId.TryGetValue(p.ProcessId, out var owner)) continue;
            p.ProcessName = owner.Name;
            p.Path = owner.Path;
            p.User = owner.User;
            if (services.TryGetValue(p.ProcessId, out var names)) p.Services = [.. names];
        }
    }

    /// <summary>
    /// The running services by process id. Reading them takes some 50 ms, too long for a drive that re-lists every
    /// 2 s, so they are read again only for an owner not seen before, or after <see cref="ServicesAge"/>.
    /// </summary>
    private static Dictionary<int, string[]> ServicesOf(List<(int, long)> owners)
    {
        lock (Lock)
        {
            var now = Stopwatch.GetTimestamp();
            var old = _servicesAt == 0 || Stopwatch.GetElapsedTime(_servicesAt, now) >= ServicesAge;
            if (!old && owners.All(ServicesFor.Contains)) return _services;
            // Owners add up between two aged reads: a query for one port must not make the next listing read again.
            if (old) ServicesFor.Clear();
            try
            {
                _services = ServiceSnapshot.Take(now).Where(s => s.ProcessId != 0).GroupBy(s => s.ProcessId)
                    .ToDictionary(g => g.Key, g => g.Select(s => s.Name).Order(StringComparer.OrdinalIgnoreCase).ToArray());
            }
            catch (System.ComponentModel.Win32Exception)
            {
                // No access to the service manager: the ports are worth showing without service names.
                _services = new();
            }
            _servicesAt = now;
            ServicesFor.UnionWith(owners);
            return _services;
        }
    }

    // ---------------------------------------------------------------- reading

    private static void ReadTable(List<PcPort> list, bool tcp, int family)
    {
        var size = 64 * 1024;
        for (var attempt = 0; ; attempt++)
        {
            var buf = Marshal.AllocHGlobal(size);
            try
            {
                var needed = size;
                var err = tcp
                    ? GetExtendedTcpTable(buf, ref needed, false, family, TCP_TABLE_OWNER_PID_ALL, 0)
                    : GetExtendedUdpTable(buf, ref needed, false, family, UDP_TABLE_OWNER_PID, 0);
                if (err == ERROR_INSUFFICIENT_BUFFER && attempt < 8)
                {
                    // Sockets open between the two calls: ask for some more than it said.
                    size = Math.Max(needed, size) + 16 * 1024;
                    continue;
                }
                // The protocol is not installed (IPv6 removed): no sockets of it.
                if (err == ERROR_NOT_SUPPORTED) return;
                if (err != 0) throw new System.ComponentModel.Win32Exception(err);
                Parse(list, buf, size, tcp, family);
                return;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
    }

    /// <summary>
    /// The rows after the count (a DWORD; the rows hold only DWORDs and bytes, so they follow without padding):
    /// MIB_TCPROW_OWNER_PID, MIB_TCP6ROW_OWNER_PID, MIB_UDPROW_OWNER_PID or MIB_UDP6ROW_OWNER_PID.
    /// </summary>
    private static unsafe void Parse(List<PcPort> list, IntPtr buf, int size, bool tcp, int family)
    {
        var table = new ReadOnlySpan<byte>((void*)buf, size);
        var v6 = family == AF_INET6;
        var row = (tcp, v6) switch { (true, false) => 24, (true, true) => 56, (false, false) => 12, _ => 28 };
        var count = Int(table, 0);
        for (var i = 0; i < count; i++)
        {
            var r = table.Slice(4 + i * row, row);
            var p = new PcPort
            {
                Protocol = tcp ? PcPortProtocol.Tcp : PcPortProtocol.Udp,
                AddressFamily = v6 ? AddressFamily.InterNetworkV6 : AddressFamily.InterNetwork,
            };
            if (tcp)
            {
                p.State = (TcpState)Int(r, v6 ? 48 : 0);
                p.LocalAddress = v6 ? Address6(r, 0, 16) : Address4(r, 4);
                p.LocalPort = Port(r, v6 ? 20 : 8);
                // A listener's remote port is not set.
                if (p.State != TcpState.Listen)
                {
                    p.RemoteAddress = v6 ? Address6(r, 24, 40) : Address4(r, 12);
                    p.RemotePort = Port(r, v6 ? 44 : 16);
                }
                p.ProcessId = Int(r, v6 ? 52 : 20);
            }
            else
            {
                p.LocalAddress = v6 ? Address6(r, 0, 16) : Address4(r, 0);
                p.LocalPort = Port(r, v6 ? 20 : 4);
                p.ProcessId = Int(r, v6 ? 24 : 8);
            }
            list.Add(p);
        }
    }

    private static int Int(ReadOnlySpan<byte> s, int at) => BinaryPrimitives.ReadInt32LittleEndian(s[at..]);

    /// <summary>A port: the first two bytes of its DWORD, in network order.</summary>
    private static int Port(ReadOnlySpan<byte> s, int at) => BinaryPrimitives.ReadUInt16BigEndian(s[at..]);

    private static string Address4(ReadOnlySpan<byte> s, int at) => new IPAddress(s.Slice(at, 4)).ToString();

    private static string Address6(ReadOnlySpan<byte> s, int at, int scope) => new IPAddress(s.Slice(at, 16), (uint)Int(s, scope)).ToString();

    // ---------------------------------------------------------------- Win32

    private const int AF_INET = 2, AF_INET6 = 23;
    private const int TCP_TABLE_OWNER_PID_ALL = 5, UDP_TABLE_OWNER_PID = 1;
    private const int ERROR_NOT_SUPPORTED = 50, ERROR_INSUFFICIENT_BUFFER = 122;

    [DllImport("iphlpapi.dll")]
    private static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);

    [DllImport("iphlpapi.dll")]
    private static extern int GetExtendedUdpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);
}

/// <summary>
/// <c>Get-PcPort</c>: the TCP listeners and connections and the UDP sockets with their owning process and its
/// services, one object per socket. A port nobody uses gives nothing: <c>if (-not (Get-PcPort 3000)) { … }</c>.
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcPort")]
[OutputType(typeof(PcPort))]
public sealed class GetPcPortCmdlet : PSCmdlet
{
    /// <summary>Local ports.</summary>
    [Parameter(Position = 0)]
    [ValidateRange(0, 65535)]
    public int[] Port { get; set; } = [];

    [Parameter]
    public PcPortProtocol? Protocol { get; set; }

    /// <summary>TCP states (Listen, Established, TimeWait…); UDP sockets have none, so they are left out.</summary>
    [Parameter]
    public TcpState[] State { get; set; } = [];

    /// <summary>The sockets of these processes.</summary>
    [Parameter]
    public int[] ProcessId { get; set; } = [];

    protected override void EndProcessing()
    {
        var found = PortTable.Read().Where(p =>
            (Port.Length == 0 || Port.Contains(p.LocalPort))
            && (Protocol is not { } protocol || p.Protocol == protocol)
            && (State.Length == 0 || (p.State is { } state && State.Contains(state)))
            && (ProcessId.Length == 0 || ProcessId.Contains(p.ProcessId))).ToList();
        PortTable.AddOwners(found);
        foreach (var p in found) WriteObject(p);
    }
}
