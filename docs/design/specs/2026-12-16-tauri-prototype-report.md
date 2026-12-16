# Tauri 2 prototype: report

Plan: `docs/design/plans/2026-12-16-tauri-prototype.md`. Measured with `scripts/bench.ps1` (see its help for what each number means).

## Machine

- Windows 11 Pro 10.0.26200, Intel Core i7-1260P, 32 GB RAM, plugged in.
- PowerShell 7.7.1 on PATH.
- Unsigned local builds; the user's own `%APPDATA%\pwshCommander` (config, keys.ps1, plugins: Azure shipped), no `startup.ps1`.

## Electron baseline (2026-12-16)

Build: `pnpm dist` at 97e3c4a (Electron 45.7.0, node-pty 1.1.0 with its bundled conpty.dll/OpenConsole), `dist/win-unpacked/pwshCommander.exe`. Two benchmark runs of 5 launches each; the table gives the second run's medians, with the first run's in brackets where it was measured.

| Metric | Electron | Notes |
|---|---|---|
| Installer (NSIS) | 118.3 MB | `pwshCommander-Setup-0.0.0-dev.exe` |
| Unpacked app folder | 366.3 MB | `dist/win-unpacked` |
| Cold start → first folder in title | 2 842 ms (2 945) | first launch of each run is slower (4.3–5.1 s): cold file cache |
| Idle working set, app tree | 477 MB (478) | 4 × pwshCommander.exe + OpenConsole.exe, pwsh not counted |
| Idle private bytes, app tree | 302 MB (301) | |
| Bulk write, 200 000 lines / ~3 MB | 873 ms | `[Console]::Out.Write` of one string; a plain console window (default terminal) takes 730–900 ms |
| Line-by-line `1..200000 \| % { $_ } \| Out-Host` | 31 677 ms (20 682) | minus the same into Out-Null (~0.45 s); spread 19–34 s across launches |

Observations:

- The line-by-line number is dominated by pwsh formatting each object (a plain console window takes ~15 s for the same command) and varies by ±30 % between launches, so it cannot carry the plan's "within 10 %" criterion. **The bulk write is the throughput criterion (d)**; the line-by-line number stays as a sanity check.
- Bulk output through the app is about as fast as a plain console window, so the PTY → main → renderer path is not the bottleneck today. A Tauri build only has to match it.
- Force-stopping the app while requests are pending logs `Error occurred in handler for 'bridge:request': Error: bridge disconnected` on stderr: expected (pending requests reject when the pipe closes).
- The benchmark restores config.json and session.json and removes its temporary startup.ps1 afterwards; checked after both runs.

## Tauri

Not measured yet (Task 8).

## Findings while porting

### ConPTY (Task 3)

- The Rust session (`src-tauri/src/{pty,pipe,session}.rs`, ~550 lines with tests) passes 7 integration tests against real pwsh and the unchanged bridge: hello, listing, **a panel `cd` while PSReadLine waits at the prompt** (the wake chord through `WriteConsoleInput`), UTF-8 split across reads (40 000 × `ü😀`), pending requests failing when pwsh is killed, and a foreign pipe client being dropped. No pwsh or OpenConsole process is left behind.
- The idle-prompt `cd` works under **both** node-pty's conpty.dll 1.23 (what Electron ships) and Windows' own ConPTY (kernel32, Windows 11 26200). Shipping without conpty.dll/OpenConsole.exe is therefore possible; which one behaves better for rendering, resize and PSReadLine is for Task 8's checklist.
- `portable-pty` (the usual Rust crate) does not fit: it always passes `PSEUDOCONSOLE_INHERIT_CURSOR`, so ConPTY sends `ESC[6n` and pwsh waits until a terminal answers, and it adds win32-input-mode, which Electron does not use. Its conpty.dll sideloading also looks up the wrong export names. An own wrapper of ~200 lines (`pty.rs`) mirrors node-pty's `conpty.cc` instead; it is the one piece of unsafe Windows code so far.
- tokio's overlapped named pipe server replaces Node's `net` server; reads and writes do not block each other.

## Functional checklist

Task 8.

## Decision

Task 8.
