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

### Sessions and IPC (Task 4)

- The unchanged renderer runs on a ~250-line `window.pc` shim (`platform/tauri.ts`) and ten Tauri commands (`sessions.rs`). The terminal, panel listings, panel → shell `cd`, terminal tabs and `exit` work as in Electron.
- Ordering differs from Electron. `ipcRenderer.send` keeps order; Tauri's `invoke` calls are separate requests. Terminal input therefore goes one write at a time per session, with keys typed meanwhile appended to the next write. Selection snapshots keep only the newest.
- PTY output goes through a `tauri::ipc::Channel` per kind (output, events), created by `start`. Each message carries the session id, as Electron's do.
- Tauri's `resource_dir()` is a verbatim `\\?\` path; scripts that build `..` paths from it break, so it is made plain before reaching pwsh.
- Open: Ctrl+V into the terminal (`navigator.clipboard.readText`) does nothing in WebView2 (Task 6).

### User files (Task 5)

- config.json, session.json and the user's keys.ps1 are shared with the Electron build and read the same way. The Rust side (`files.rs`, ~150 lines plus tests) only does file access: atomic writes that fall back to writing in place when a rename is refused, and the keys.ps1 backup. The rules stay in the shared TypeScript the Electron main process uses (`mergeConfig`, `configPatch`, `parseLastPaths`, `buildUserKeys`), called from the shim.
- **Gap to close in a full migration:** `save_config_raw` and `keys_write` accept whatever the page sends. Electron's main process filters config patches (`ipcGuard.configPatch`) because the renderer is not trusted. In the prototype only the shim filters, so a compromised page could write any setting, including `editor`, which runs a program. A migration must move `configPatch` and the keys.ps1 decision into Rust.

### Windows integration (Task 6)

Checked by hand at 150 % display scaling:

| Check | Result |
|---|---|
| Shell icons (`.exe`, `.lnk` with arrow, folders) | works (bridge `icons` op, unchanged) |
| Explorer menu (Ctrl+Shift+F10, "Windows menu…") | opens at the item: `inner_position()` + scale factor gives the same point as Electron's `dipToScreenPoint` |
| Its "Send to" submenu | fills in on hover (IContextMenu2/3 messages reach the bridge's owner window) |
| Properties (Alt+Enter) | opens |
| Shift+right click (extended verbs) | not confirmed: the automated Shift+right click reached the page without Shift and opened the app's own menu |
| Drag a selection out to Explorer | copied `[x] ü.txt` into the target folder |
| Drag back onto our own window | ends as "dropped", but wry's drop target takes it and nothing happens (Task 7) |
| Ctrl+Shift+C | puts the path (with `ü`) on the clipboard |
| Ctrl+V into the terminal | pastes (it did nothing before the clipboard bridge) |
| About | shows Tauri 2.13.1 and WebView2's Chromium 159 |
| Browse (plugin form), open config/keys/plugins, third-party notices, links | not tried by hand; the guards are unit-tested |
| 100 % scaling | not tried |

- **WebView2 refuses `navigator.clipboard.readText`**, so the page gets the clipboard through Rust. In a full migration the renderer would call `window.pc` for clipboard text instead of `navigator.clipboard`.
- **Every plugin is used from Rust**, so the page has no plugin permissions. That is the same trust split as Electron's main process; Tauri's capability files would only matter for plugins called from the page.
- **Drag-in conflict for Task 7:** wry registers its own OLE drop target while `dragDropEnabled` is on (the default). Drag-out still works, since it is our own `DoDragDrop`. A drop on the window, though, goes to Tauri's drag-drop event, not to the page's HTML `drop` handlers.

### Drops and media (Task 7)

Checked by hand at 150 %:

| Check | Result |
|---|---|
| F3 on a `.jpg` in `a #b c ü\` (`wall #1.jpg`) | shows, served by `http://pcmedia.localhost/` |
| PgDn to `clip #2.mp4`, seek to 15 s | plays with sound controls; the seek lands on the 15 s frame (range requests) |
| Drag a file from one panel onto the other | the copy dialog opens with the right destination; OK copies it |
| Drag a file onto the terminal | its quoted path is inserted after the prompt, nothing runs |
| Hover feedback (drop badge, terminal highlight) during a drag started in our own window | **missing** (see below) |
| Drop from Explorer, Shift to move, a folder row as the target | not tried: computer use cannot drag out of Explorer |

- **The drop model.** `dragDropEnabled` stays on, and the page replays Tauri's native drag events as DOM events (plan, Task 7 "Done differently"). The existing drop code runs unchanged. What the native event does not give:
  - **Effects:** the source's allowed effects are unknown, so every drag is offered as `all`. A move-only source (some apps' documents) gets a copy instead of the move Electron does. A source that forbids move still gets one with Shift, so the app would delete what the source meant to keep.
  - **Virtual files** (Outlook attachments, a mail as `.msg`): Chromium writes them to `%TEMP%`, but wry's drop target only takes `CF_HDROP`. They do not drop at all.
  - **Modifiers:** Shift is read from the keyboard state at each event.
- **Our own drag-out blocks the event loop.** `DoDragDrop` runs on the main thread, and Tauri delivers the window's `over` events only once it returns: all of them arrived in the same second as the drop. Drops between the panels and onto the terminal work, but without the badge or highlight while dragging. Electron shows both. Running `DoDragDrop` on a thread of its own (an STA with OleInitialize) should fix this; that is a migration item.
- **Full parity would mean our own `IDropTarget`** on the WebView2 window: `dragDropEnabled: false`, then WebView2's own HTML drag events (CompositionController), or a native drop target that reads `FileGroupDescriptorW` and the allowed effects. A migration item, roughly 2–3 days.
- **Chromium keeps `effectAllowed` at `none` on a script-made `DataTransfer`**, whatever is set; an own property on the instance gets around it. If a WebView2 update makes that property read-only, every drop is refused, so the replay needs a test in the app's own end-to-end suite.
- **pcmedia** works with WebView2's custom-scheme URL (`http://pcmedia.localhost/<path>`, already allowed by the CSP in tauri.conf.json). The handler reads at most 8 MiB per open range; Electron streams the whole rest of the file.

## Functional checklist

Task 8.

## Decision

Task 8.
