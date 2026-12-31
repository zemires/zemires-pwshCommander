# Network ports drive `Ports:` (#38)

Status: design, decisions taken 2026-12-31. Plan to follow in `docs/design/plans/`.

The issue: a `Ports:` drive with TCP/UDP listeners and connections and their owning process, refreshed while shown; kill the owning process, go to its `Proc:` entry. Listed as a P3 tool in `2026-12-13-plugin-tools-design.md`. What it builds on is done: `Register-PcDrive` (#19), scoped keys (#20), `Proc:` (#24), `Svc:` (#25).

## Intent

The question it answers first is "which process has port 3000, and can I stop it?", without leaving the keyboard or parsing `netstat`. Looking through connections comes second.

- **Goals:** listeners visible as soon as the drive opens; fast enough to refresh every 2 s; every action an ordinary command in the terminal; the same keys as `Proc:`.
- **Non-goals:** a packet or traffic monitor, firewall management, port scanning, remote computers.
- **Anti-goals:** a listing that slows the panels down; network traffic caused by looking (DNS lookups).

## Decisions

| # | Question | Decision |
|---|---|---|
| 1 | Data source | A public bridge cmdlet **`Get-PcPort`** on Windows' own tables (`GetExtendedTcpTable`, `GetExtendedUdpTable`). |
| 2 | Layout | **TCP listeners at the root**; the folders `Connections` and `UDP` above them. |
| 3 | Rows | **One per port and process**: IPv4, IPv6 and several addresses are merged. |
| 4 | Names | **Port first**: `3000 node (5150)`; connections `52344-443 chrome (4242)` (local port, remote port). |
| 5 | TimeWait | Not in the panel; `Get-PcPort` returns it. |
| 6 | Kill | A dialog that shows every port the process will lose; types `Stop-Process`. |
| 7 | Go to process | The **other panel** opens `Proc:\All` with the process selected. |
| 8 | Split core / plugin | The cmdlet is core (plugin API); everything else is a script-only shipped plugin, `resources/plugins/Ports`. |

## Approaches

**Data source.** Measured 2026-12-31 on the owner's machine (throwaway benchmark, not committed):

| Source | Time | |
|---|---|---|
| `GetExtendedTcpTable` + `GetExtendedUdpTable`, IPv4 and IPv6 | **about 2 ms** (max 14 ms), 237 rows | chosen |
| `netstat -ano` | 146 ms | a process per refresh, and text to parse |
| `Get-NetTCPConnection` + `Get-NetUDPEndpoint` | 761 ms (4479 ms the first time) + 249 ms | too slow for a refreshing drive; also returns 83 `Bound` rows |

**Layout.**

- *Listeners at the root (chosen):* the main question is answered on opening. The root mixes two folders with items, as `Proc:\` does with `All`.
- *Everything in one flat list:* 237 rows, most of them connections; the listeners get lost.
- *A tree by process:* repeats `Proc:`, and hides the port one is looking for.
- *Three folders (`Listening`, `Connections`, `UDP`):* tidy, but one more Enter for the main case.

## Bridge: `Get-PcPort` (new, `Ports.cs`)

`Get-PcPort [[-Port] <int[]>] [-Protocol Tcp|Udp] [-State <state[]>] [-ProcessId <int[]>]`

- Writes one `PwshCommander.Bridge.PcPort` per **socket**, not merged, sorted by local port: `Protocol` (`Tcp`, `Udp`), `AddressFamily`, `LocalAddress`, `LocalPort`, `RemoteAddress`, `RemotePort` (empty and 0 for listeners and UDP), `State` (`$null` for UDP), `ProcessId`, `ProcessName`, `Path`, `User`, `Services` (names).
- State names are those of .NET's `TcpState` (`Listen`, `Established`, `CloseWait`, `TimeWait`…).
- `-Port` matches the local port. A port nobody uses gives nothing and is no error: `if (-not (Get-PcPort 3000)) { … }`.
- Process name, path and user come from `ProcessSnapshot` (#24). A process that ended between the two reads has an empty name.
- `Services` are the running services with that process id, from `ServiceSnapshot` (#25). That snapshot costs about 50 ms, so the map is kept, and read again only when a process not seen before owns a socket, or after 30 s.
- The tables are read on every call: 2 ms needs no cache, and a listing right after a kill is true. The buffer grows and the read is repeated when a table outgrew it in between.
- No elevation needed. `Path` and `User` stay empty where Windows refuses to tell.
- It is a plugin API addition: 1.21, or the next free number when it lands.

## Plugin: `resources/plugins/Ports`

### Drive

```
Ports:\                        Address           State        Service
  Connections\
  UDP\
  135 svchost (1480)           all               Listen       RpcSs
  3000 node (5150)             localhost         Listen
Ports:\Connections\
  52344-443 chrome (4242)      140.82.121.4      Established
```

- `Register-PcDrive Ports -Refresh 2s`, with `-List` and `-Item`. No `-Remove`: `Remove-Item Ports:\…` would read as closing the port while it kills a process, so killing has its own command.
- **Merging:** items are grouped by local port and process; in `Connections` by local port, remote port and process. Two hosts using the same remote port on one local port thus share an item, which lists both addresses.
- **Names** start with the port, so they sort numerically (the panels' name sort is numeric; plugin columns do not sort). Addresses stay out of names: a dot would put the rest into the Ext column. A path is resolved by its ports and process id, and the process name must still match, as in `Proc:`.
- `Connections` holds every TCP socket that is neither listening nor in `TimeWait`. `TimeWait` sockets have no process any more (47 of the 125 rows that were not listening in the measurement).
- `UDP` holds bound UDP sockets. UDP has no connections, so there is no remote address or state.

### Columns, colours, F3

- Panels take three plugin columns, the same for all folders of the drive:
  - **Address:** a listener's or UDP socket's local address: `all` (0.0.0.0 or ::), `localhost` (127.0.0.0/8 or ::1), else the addresses. For a connection, the remote address.
  - **State:** the TCP state; several are joined when merged sockets differ.
  - **Service:** the services the process hosts, which names what is behind `svchost` (here 10 of the 11 `svchost` processes with sockets host exactly one).
- **Colours:** orange for a listener or UDP socket bound to more than localhost; dim for other users' processes. Orange says what the socket is bound to, not that the firewall lets anyone in; the documentation says so.
- **Format view** (`Ports.format.ps1xml`): port, protocol, local and remote addresses, state, process, id, service, user, path.
- **F3:** the same as a list, with the process's command line (`Get-PcProcess -Detail`).

### Actions (in `Ports:` only)

| Key | Menu | Does |
|---|---|---|
| F8, Del | Kill process… | The kill dialog |
| Alt+Enter | Go to process | `Select-PcItem -Other 'Proc:\All\node (5150)'` |

- **Kill dialog** (`Show-PcDialog`): the preview lists each chosen process once, then every port it holds, not only the selected ones. The checkbox "Show connections too" (on) leaves out its connections when there are many. OK types `Stop-Process -Id 5150 -Force`.
  - A process that hosts services gets a warning row naming them; stopping them in `Svc:` is the cleaner way.
  - `System` (id 4, which holds the ports of http.sys and SMB) cannot be killed: the command says so instead of opening the dialog. With other processes selected too, it is left out, with a warning row.
  - When Windows denies the kill, the app's "Retry as administrator" applies, as in `Proc:`.
- **Go to process** takes the first selected item. Without the drive `Proc:` (plugin Processes disabled), it is an error that says so.
- The plugin does not depend on the Processes or Services plugins otherwise: it uses the bridge's cmdlets, not their functions.
- A hotlist entry `Network ports` opens the drive (icon `globe`).

## Left out

- **Closing one connection:** `SetTcpEntry` works for IPv4 only and needs administrator rights.
- **Host names of remote addresses:** lookups are slow, and tell the DNS server which addresses are being looked at.
- **Firewall rules, traffic per connection.**
- **macOS:** Windows only for now; the macOS epic would need its own data source behind `Get-PcPort`.

## Tests and documentation

- `tests/int/ports.int.test.ts` (own session). The test opens its own sockets on free ports and never assumes others:
  - `Get-PcPort` finds a TCP listener, an established connection and a UDP socket with the right process id; an unused port gives nothing.
  - A listener on IPv4 and IPv6 is one item; its name resolves with `Get-Item`, and no longer after the socket closes.
  - The address shows as `localhost` or `all`.
  - The kill dialog's preview lists all ports of a child process with two listeners, and its command stops that process; id 4 is refused.
  - "Go to process" without `Proc:` gives the error.
- `docs/plugins.md`: `Get-PcPort` in the API reference and in the "Added so far" list, and a section "Shipped: Ports". `docs/architecture/shipped-plugins.md`: a bullet.

## Left to the builder

- Column widths, dialog wording, and the names of the plugin's own functions.
