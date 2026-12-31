# Network ports drive: implementation plan

**Goal:** the `Ports:` drive (#38): who listens on a port, kill it, go to its process.

**Architecture:** the bridge cmdlet `Get-PcPort` reads Windows' TCP and UDP tables and adds the owning process and its services from the existing snapshots. The script-only plugin `Ports` merges the sockets into items, as `Processes` and `Services` do for theirs.

**Spec:** [../specs/2026-12-31-ports-drive-design.md](../specs/2026-12-31-ports-drive-design.md)

## Constraints

- `Get-PcPort` is plugin API 1.21; the plugin's `ApiVersion` is `1.21`.
- No elevation and no DNS lookups for listing.
- The plugin uses bridge cmdlets only, no functions of the Processes or Services plugins.
- Panels take three plugin columns: Address, State, Service.

## Review focus

1. A socket whose owner has exited (Windows keeps the dead id for inherited handles): it is listed as `3000 unknown (5150)`, and nothing fails. (Task 1, 2)
2. The process id reused by another program between listing and acting: the item no longer resolves, so nothing is killed. (Task 2)
3. The IPv4 client of a dual-stack socket shows with its plain IPv4 address, not `::ffff:10.0.0.5` (Windows lists it in the IPv4 table). (Task 1)
4. A process that listens on both localhost and all addresses shows as exposed. (Task 2)
5. `System` among several selected processes: the others can still be killed. (Task 2)

## Task 1: `Get-PcPort`

**Files:** create `bridge/PwshCommander.Bridge/Ports.cs`; test `tests/int/ports.int.test.ts`.

**Produces:** `Get-PcPort [[-Port] <int[]>] [-Protocol Tcp|Udp] [-State <TcpState[]>] [-ProcessId <int[]>]` → `PcPort`: `Protocol`, `AddressFamily`, `LocalAddress`, `LocalPort`, `RemoteAddress`, `RemotePort`, `State`, `ProcessId`, `ProcessName`, `Path`, `User`, `Services`.

- [x] Test: a TCP listener, its connection and a UDP socket of the test process are found with its id and name; an unused port gives nothing.
- [x] `PortTable.Read()`: `GetExtendedTcpTable` (class 5) and `GetExtendedUdpTable` (class 1), IPv4 and IPv6, growing the buffer on `ERROR_INSUFFICIENT_BUFFER`.
- [x] Owners from `ProcessSnapshot.Take()`, taken anew when an id is missing; services by process id, read again for a new owner or after 30 s.

## Task 2: plugin `Ports`

**Files:** create `resources/plugins/Ports/{plugin.psd1,Ports.ps1,Ports.format.ps1xml}`; same test file.

**Produces:** `Get-PortItem -Folder ''|Connections|UDP [-Port] [-ProcessId]`, `Resolve-PortPath`, `Get-PortKillPlan`, `Get-PortKillCommand`, `Show-PortKillDialog`, `Show-PortProcess`; commands `port-kill`, `port-process`.

- [x] Test: the three folders, merging, names, columns, format view, F3, an item gone after its socket closed.
- [x] Test: the kill dialog's preview and command on a child process; `System` refused; "Go to process" with and without `Proc:`.
- [x] Drive, columns, colours, dialog, keys, menu, hotlist entry.

## Task 3: documentation

- [x] `docs/plugins.md` (cmdlet table, `Get-PcPort` section, "Shipped: Ports", "Added so far" 1.21), `docs/architecture/shipped-plugins.md`, `resources/plugins/README.md`, `README.md`, the introduction (`intro.ps1`).

## Checks

`pnpm bridge`; `pnpm exec vitest run --config vitest.int.config.ts tests/int/ports tests/int/samples tests/int/intro tests/int/processes tests/int/services`; `pnpm test`; `pnpm typecheck`; `pnpm lint`; `pnpm lint:ps`.
