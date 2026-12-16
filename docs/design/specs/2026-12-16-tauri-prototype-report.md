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

## Tauri (2026-12-16)

Build: `pnpm tauri:build` (Tauri 2.13.1, release profile with LTO, `opt-level s`, `panic abort`, `strip`), installed per user from the NSIS setup with `/S` into `%LOCALAPPDATA%\pwshCommander (Tauri)`. Same machine, user files and `scripts/bench.ps1` as the baseline.

The machine was busier in the afternoon, so Electron was measured again right after the first Tauri run (column "Electron, again"). The Tauri numbers below are from the final build (4 ms output coalescing, see "Throughput"). They are the medians of 3 launches; the 5-launch run before the coalescing change gave the same start and memory figures.

| Metric | Electron (baseline) | Electron, again | Tauri | Tauri vs Electron again |
|---|---|---|---|---|
| Installer (NSIS) | 118.3 MB | 118.3 MB | **2.4 MB** | −98 % |
| Installed app folder | 366.3 MB | 366.3 MB | **6.4 MB** | −98 %; WebView2 is part of Windows and not counted |
| Cold start → first folder in title | 2 842 ms | 6 748 ms | 2 753 ms (first run), 4 522 ms (final run) | noisy (see below) |
| Idle working set, app tree | 477 MB | 494 MB | 507 MB | +3 % (+6 % against the baseline) |
| Idle private bytes, app tree | 302 MB | 318 MB | 253 MB | −20 % |
| Working set, 3 sessions | — | 562 MB | 570 MB | +1 % |
| Private bytes, 3 sessions | — | 383 MB | 298 MB | −22 % |
| Bulk write, 200 000 lines / ~3 MB | 873 ms | 965 ms | **766 ms** (1 724 ms before coalescing) | −21 % |
| Line-by-line `1..200000 \| % { $_ } \| Out-Host` | 31 677 ms | 36 992 ms | 28 318 ms (56 328 ms before) | −23 % |

- **Process tree:** Tauri is pwshCommander-tauri.exe, six msedgewebview2.exe and one OpenConsole per session; Electron is four pwshCommander.exe and one OpenConsole per session. The 3-session numbers come from a scratch script that adds tabs through a temporary `startup.ps1` (`New-PcSession`), measured the same way as bench.ps1.
- **Start time** depends mostly on machine load. Electron took 2.8 s in the morning and 6.7 s in the afternoon. Tauri took 2.75 s in its first afternoon run, and 4.4–6.1 s in the final one an hour later. Neither build is shown to start faster; the plan sets no criterion for it.
- **Working set** counts pages WebView2 shares with Edge and the rest of Windows. Private bytes, what the app itself commits, are 20 % lower with one session and 22 % lower with three.
- **Throughput:** the first build sent every PTY read to the page as its own Channel message, and each message is a script WebView2 evaluates. Bulk output then took 1.7–1.9× Electron's time. Gathering output for 4 ms per message (`COALESCE_MS` in sessions.rs, a quarter of a frame) made both throughput numbers better than Electron's.

### Found while packaging

- **CSP:** Tauri adds its IPC origins only to an existing `connect-src`. With `default-src 'self'` alone, every IPC fetch is blocked, and Tauri falls back to postMessage with a console warning. The policy now has `connect-src ipc: http://ipc.localhost`. In the release build (checked over WebView2's DevTools port, `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port`) the console then shows no CSP violation. The only warnings left are about the local-only Caskaydia Cove font: Tauri answers its missing URL with `index.html`, where Electron's `file:` gives a 404.
- **Window title:** Tauri does not follow `document.title`. `followTitle` in the shim sends every change to a `set_title` command, so the taskbar and Alt+Tab show the folder as with Electron. bench.ps1 needs this to time the start.
- **Permission prompts:** Electron grants web permissions silently, while WebView2 asks the user. Settings lists the installed fonts with `queryLocalFonts`, so opening it asked for font access. `permissions.rs` answers WebView2's `PermissionRequested` for `LOCAL_FONTS` from the app's own page (`http://tauri.localhost`, the dev server in debug builds); every other permission keeps the prompt. Checked with a fresh WebView2 profile: the state is `prompt` before, `granted` after the call, and no dialog shows. A full migration should list what else the page uses: clipboard writes go through Rust already.
- **Installer hook** (`src-tauri/nsis/hooks.nsh`): a message when `cmd /c where pwsh.exe` finds nothing; silent installs skip it. The 7.4.6 version check, the Store alias and "Check again" are not ported.
- **Unsigned:** the setup is unsigned; signing the exe and the installer is part of the updater item below.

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

Installed release build, 150 % scaling, unless a row says otherwise. "Dev" means checked in the `tauri dev` build of Task 6 or 7, with the same code.

| Item | | Note |
|---|---|---|
| F5 copy | ✓ | as a job (Shift+Enter) onto an existing file: the job's overwrite question, Overwrite replaced it |
| F6 move | ✓ | also the foreground overwrite question: Cancel left both files |
| F7 new folder | ✓ | |
| F8 / Shift+F8 delete | ✓ | the dialog follows `deleteToRecycleBin` |
| Ctrl+N tabs, `exit` | ✓ | the tab bar shows two sessions; `exit` drops the tab |
| Find files (Alt+F7) + list popup | ✓ | `*.txt` containing "needle" found `sub\c.txt`; the window title shows the list's title |
| Zip browsing | ✓ | Enter on a `.zip` lists its entries, `..` leaves it |
| F3 text + highlighting | ✓ | PowerShell highlighted (lazily loaded chunk, under the release CSP) |
| Media view | ✓ | jpg in the release build; mp4 with seeking in dev |
| Drag out | ✓ | dev: a file dropped on Explorer was copied |
| Drop in (files) | ✓ | dev: panel to panel opens the copy dialog; onto the terminal inserts the path. No hover feedback while dragging from our own window (known fix: run `DoDragDrop` on its own thread) |
| Drop in (folder, Explorer source, Shift = move) | ? | not tried: computer use cannot drag out of Explorer |
| Drop in (Outlook attachment) | ✗ | wry's drop target takes only `CF_HDROP` (known fix: our own `IDropTarget`) |
| Shell menu at 150 % | ✓ | dev: at the item, Send to fills in, Properties opens; 100 % not tried |
| Ctrl+C / Ctrl+V files | ✓ | a folder copied from one panel to the other through the clipboard |
| Run as administrator | ~ | `Invoke-PcAdmin` ran through the helper with `PWSHCMD_ADMIN_NOELEVATE=1`; the UAC prompt itself not tried |
| Background job with overwrite question | ✓ | see F5 |
| xterm WebGL renderer | ✓ | its canvases are there, no context-loss warning in the console |
| IME / AltGr (`@`, `{`, `\` on Swiss German) | ? | needs a person at the keyboard: automated typing does not press AltGr |

## Decision

**Against the plan's criteria: go with conditions. Recommendation: stay on Electron for now** (see "Recommendation" at the end). The pull request stays a draft as the reference for a later migration.

Against the plan's criteria:

| Criterion | Result |
|---|---|
| (a) no ✗ without a known fix | met: the one ✗ (Outlook attachments) and the missing hover feedback have known fixes, below. Two `?` rows still need a person |
| (b) installer at least 50 % smaller | met: 2.4 MB against 118.3 MB (−98 %) |
| (c) idle RSS not higher than Electron | barely missed on working set (+3 %), met on private bytes (−20 %, −22 % with three sessions) |
| (d) bulk write within 10 % of Electron | met after the coalescing fix: 766 ms against 965 ms |

The gain is size and memory. The installer and the installed app are about 2 % of Electron's, and the app commits about a fifth less memory. Start time and throughput are no worse. The cost is the code that is not ported yet, estimated below, and a second runtime to keep in step: the Rust core instead of Node.

Conditions before a migration starts:

1. Check the two `?` rows by hand: a drop from Explorer (folder, Shift = move) and AltGr/IME input.
2. Decide on the agent: port it to Rust, or keep it in a Node sidecar. A sidecar would give back part of the size gain.
3. Accept the updater change: Tauri's updater signs with its own key and reads its own `latest.json`, so the feed, the release workflow and the winget flow change.

Effort for what the prototype left out, in days:

| Item | Days |
|---|---|
| Agent (`src/main/agent`: providers over SSE, DPAPI secrets, GitHub device flow, script library) in Rust | 6–8 |
| Updater, code signing and the update feed (tauri-plugin-updater, `signCommand` for Artifact Signing, release workflow, winget) | 3–4 |
| Integration tests: the 189 Electron tests drive `PwshSession` from Node; port them to Rust, or test the bridge on its own and keep a few end-to-end tests | 4–6 |
| Our own `IDropTarget` (virtual files, allowed effects) and `DoDragDrop` on its own thread (hover feedback) | 3–4 |
| Viewer windows (#84) | 1–2 |
| Installer: the PowerShell 7.4.6 check, Store alias, "Check again" | 1 |
| Config and keys guards in Rust (`configPatch`, keys.ps1 writes; see Task 5) | 1 |
| Third-party notices for Rust crates (`cargo about`) and the About dialog | 1 |
| CI (`ci.yml`, `release.yml`) and docs (CLAUDE.md, README) | 2 |
| **Total** | **22–29** |

### Recommendation (2026-12-16)

**Stay on Electron for now.** The criteria above say Tauri *can* replace Electron. Whether it is worth a migration is a separate question, and today the answer is no:

- **The gains are small for users:**
  - **Download size** is the one large win (2.4 MB against 118 MB). But pwshCommander is installed once (installer, winget), and updates already download only changed blocks (blockmaps).
  - **Memory:** private memory is about a fifth lower (65–85 MB), and the working set is the same.
  - **Speed:** start time is within the machine's noise. Terminal throughput is bound by pwsh's formatting, not by the app.
- **The costs are large and lasting:**
  - **Work:** 22–29 days to reach parity, before the regressions a port usually brings late.
  - **Two languages:** TypeScript and Rust from then on. The agent, update logic and file handling would move to Rust, and the integration tests would be rewritten.
  - **Floating browser engine:** WebView2 updates with Windows instead of a Chromium pinned per release. The drop replay already relies on a Chromium quirk (`effectAllowed`), which a WebView2 update could break on users' machines.
  - **Rebuilds:** drag and drop needs its own Windows code to match Electron, and signing, the update feed and the winget flow would be rebuilt.
- **Timing:** the app is still growing fast (agent, plugins, Azure provider). Porting now would slow that work for a gain users barely notice.

Revisit when one of these holds:
- users report memory or download size as a problem
- a distribution channel makes 118 MB an obstacle
- a Rust core is wanted for other reasons (bridge or performance work)
- keeping up with Electron's security releases becomes a burden

The prototype makes that later move cheaper. The risky parts are proven: ConPTY, the bridge pipe, the Explorer menu, the media protocol and the packaging. This report lists what is left.

Pull request #120 stays open as a draft and is not merged, so `main` carries no second app that CI never builds.
