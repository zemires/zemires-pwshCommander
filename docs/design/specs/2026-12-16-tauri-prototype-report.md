# Tauri 2 prototype: report

Plan: `docs/design/plans/2026-12-16-tauri-prototype.md`. Measured with `scripts/bench.ps1` (see its help for what each number means). The script was removed with Electron (2026-12-17); it is in the history, e.g. `git show 0452741:scripts/bench.ps1`.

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
- **Unsigned:** local builds are unsigned; `release-tauri.yml` signs the exe and the installer (see "Updates").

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
- **Closed on 2026-12-17** (see "Argument checks, notices and the installer check"): `save_config_raw` and `keys_write` accepted whatever the page sent. Electron's main process filters config patches (`ipcGuard.configPatch`) because the renderer is not trusted. In the prototype only the shim filters, so a compromised page could write any setting, including `editor`, which runs a program. A migration must move `configPatch` and the keys.ps1 decision into Rust.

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
| Drop in (files) | ✓ | release build, WebView2's own drops (see "Drops" below): panel to panel, onto a folder row and onto the terminal, with the badge, row and terminal highlight while dragging |
| Drop in (folder, Explorer source, Shift = move) | ✓ | checked by hand (2026-12-16), with the replay and again with WebView2's own drops |
| Drop in (Outlook attachment) | ~ | as Electron: the new Outlook (`olk.exe`, a web app) offers only a custom web type, `attachment`, no files, so neither build accepts it (checked by hand). Classic Outlook's virtual files: the save fallback is ported, not checked |
| Shell menu at 150 % | ✓ | dev: at the item, Send to fills in, Properties opens; 100 % not tried |
| Ctrl+C / Ctrl+V files | ✓ | a folder copied from one panel to the other through the clipboard |
| Run as administrator | ~ | `Invoke-PcAdmin` ran through the helper with `PWSHCMD_ADMIN_NOELEVATE=1`; the UAC prompt itself not tried |
| Background job with overwrite question | ✓ | see F5 |
| xterm WebGL renderer | ✓ | its canvases are there, no context-loss warning in the console |
| IME / AltGr (`@`, `{`, `\` on Swiss German) | ✓ | checked by hand (2026-12-16): terminal, quick filter (Ctrl+S) and rename (Shift+F6) |

## Decision

**Against the plan's criteria: go with conditions. Recommendation: go, after a time-boxed step that proves the two risky pieces** (see "Recommendation" at the end).

Against the plan's criteria:

| Criterion | Result |
|---|---|
| (a) no ✗ without a known fix | met: the one ✗ (Outlook attachments) and the missing hover feedback have known fixes, below. Every other row was checked, by automation or by hand |
| (b) installer at least 50 % smaller | met: 2.4 MB against 118.3 MB (−98 %) |
| (c) idle RSS not higher than Electron | barely missed on working set (+3 %), met on private bytes (−20 %, −22 % with three sessions) |
| (d) bulk write within 10 % of Electron | met after the coalescing fix: 766 ms against 965 ms |

The gain is size and memory. The installer and the installed app are about 2 % of Electron's, and the app commits about a fifth less memory. Start time and throughput are no worse.

### What is left (2026-12-17)

The renderer, the C# bridge, `init.ps1` and the plugins carry over unchanged; they are by far most of the code. Only Electron's main process (`src/main`, about 2 700 lines of TypeScript without tests) is replaced. Ported so far: sessions and the terminal, the bridge pipe, IPC, the user files, the Explorer menu, icons, the clipboard, drag-out, file drops (WebView2's own), the media protocol, the agent, the updater, viewer windows, Electron's argument checks, the third-party notices and the installer's PowerShell check. No member of `window.pc` is a stub any more. Since the first version of this report the branch also took main's changes (ShellExtensions plugin, terminal resize, settings fixes), the themed dropdowns with the full font list (the bridge's `fonts` op, so no font permission prompt), and the removal of GitHub Models (retired by GitHub; a Copilot provider is #125, not part of the migration).

The integration tests need no port. They drive the bridge and `init.ps1` through the Node `PwshSession`, not through Electron, so they keep running in Node as they are; the Rust layer has its own tests (`cargo test`, 40, `src-tauri/tests/session.rs` runs real pwsh).

Remaining work, in working days with Claude Code doing the implementation (the prototype's eight tasks took about one such day):

| Item | State | Days |
|---|---|---|
| ~~Signed release in CI~~: `release-tauri.yml` from `main` | done 2026-12-17, see "First CI runs" below; the upload to `win-x64-tauri/` goes with the first real release | — |
| **Moving Electron users over**: one last Electron release whose `latest.yml` points at an installer that installs the Tauri build and removes the Electron one; the final product name and install folder (now `pwshCommander (Tauri)`, per user); the winget manifest for the new installer | not started | 0.5–1 |
| ~~Viewer windows~~ (#84, Alt+F3) | done 2026-12-17, see "Viewer windows" below | — |
| ~~Installer prerequisite check~~ | done 2026-12-17, see "Argument checks, notices and the installer check" | — |
| ~~IPC guards in Rust~~ | done 2026-12-17, same section | — |
| ~~Third-party notices~~ | done 2026-12-17, same section; the license texts of six crates without a license file are left | — |
| **CI** (`ci.yml`: `cargo test`, clippy, `tauri build`, `check-package.ps1` on the Tauri output) and the switch of `release.yml`; docs (CLAUDE.md, README: build commands, architecture of the Rust layer) | `release-tauri.yml` only | 1 |
| **Checks by hand**: classic Outlook attachments (virtual files), the UAC prompt of Run as administrator, the Explorer menu at 100 % scaling | open | with the above |
| **Removing Electron**: `src/main` (except what the page and the integration tests use: the agent's TypeScript, `session.ts`), the preload, electron-builder and its config | after the release | 0.5 |
| **Total** | | **about 2–2.5** |

An earlier version of this report said 22–29 days. That counted conventional developer days and a port of the integration tests that is not needed.

Code signing and the feed are now proven by a run from `main`. The risk left is the switch of existing Electron installs has to work the first time, because a broken last Electron update cannot be fixed by another one.

Conditions:

1. Done: AltGr input and drops from Explorer (Shift = move included) were checked by hand.
2. Done: the agent is ported (see "The agent" below); no Node sidecar. Checked by hand with a real provider.
3. Done: the updater change is accepted and built: Tauri's updater signs with its own key (stored as `TAURI_SIGNING_PRIVATE_KEY` in the `signing` environment) and reads its own `latest.json` (see "Updates" below).

### Drops (2026-12-16)

Replaced the replay with WebView2's own drop handling, instead of writing an `IDropTarget`. With `dragDropEnabled: false` wry registers no drop target, so WebView2 takes drops itself, the way Chromium does in Electron: the page gets real HTML drag events with the source's allowed effects and Shift, the hover feedback shows during our own drags (OLE's modal loop pumps WebView2's messages), and virtual files should arrive as temp files. `platform/dragDrop.ts` and the `shift_down` command are gone.

The page cannot see a dropped file's path. Electron's `webUtils.getPathForFile` became `pathsForFiles` (async) in `PcApi`: the Tauri build posts the Files with `chrome.webview.postMessageWithAdditionalObjects('pcPaths:<id>', files)`, and `src-tauri/src/drop_paths.rs` answers with each `ICoreWebView2File`'s path, only for the app's own page. The request is a string because wry's message handler, registered first, fails on an object message and WebView2 then skips later handlers; Tauri's IPC logs the string as a console error and ignores it. `refuseStrayDrops` stops a file dropped outside the panels and the terminal from replacing the app (Electron refuses that navigation in main).

Checked in the release build: a drag from one panel to the other shows "Copy to this folder · Shift: move" and the panel highlight, the copy dialog has the right destination and OK copies; a folder row lights up and becomes the destination; the terminal lights up and gets the quoted path; a drop on the title bar does nothing. Drops from Explorer, Shift = move included, were checked again by hand.

Outlook: a drag from the new Outlook (`olk.exe`) reaches the page with one custom web type, `attachment`, and no files, so the panels refuse it. Electron refuses it the same way (checked by hand): supporting the new Outlook would be a feature of its own, for both builds. Classic Outlook offers virtual files, which Chromium writes to temp files; for one that still arrives without a path the save fallback is ported (`src-tauri/src/drop_files.rs`, Electron's `dropFiles.ts`: chunks sent as raw invoke bodies, safe unique names, a Mark of the Web, folders older than a day swept at start). Not checked with classic Outlook.

Later (#88): the app now has its own `IDropTarget` (`src-tauri/src/drop_target.rs`, WebView2's external drop turned off), which asks for `CF_HDROP` at the drop, so the new Outlook's delayed rendering gives paths, and hands virtual files to the session as the `Drop:` drive, copied with a typed `Copy-PcItem`/`Move-PcItem`. `pathsForFiles`, `drop_paths.rs`, `drop_files.rs` and `refuseStrayDrops` are gone (with external drops off, nothing reaches the page to navigate it). See CLAUDE.md, Drag and drop.
### The agent (2026-12-16)

Ported, with one implementation for both builds instead of a Rust copy. The conversation runs in the page with Electron main's own TypeScript: `AgentService`, the loop, the OpenAI and Anthropic providers, the SSE parser and the system prompt. `service.ts` lost its Node imports for that (its options may answer asynchronously; `buildSystemPrompt` moved to `systemPrompt.ts`). `platform/agent.ts` gives it a `fetch` over Rust. Rust (`src-tauri/src/agent`) holds what the page must not:

- **Keys** (`secrets.rs`): `secrets.json` in Electron's own safeStorage format (`v10`, AES-256-GCM, the key in `Local State` under DPAPI), so both builds read each other's keys. Checked: the Rust store decrypts the key Electron saved.
- **HTTP** (`http.rs`, reqwest with Windows' SChannel): the page sends `{{pc-secret:<id>}}` in place of a key. Rust puts the key in only for a request to that provider's configured origin (https, or http on loopback), refuses redirects, and masks the key as `***` in everything it sends back, line by line, so a key split across reads is masked too.
- **GitHub sign-in** (`github.rs`): the device flow; the token went straight into `secrets.json`. Removed on 2026-12-17 with GitHub Models, which GitHub retired (issue #125 for a Copilot provider).
- **Files**: the shipped and user instructions, `agent.md`, the script library (`scripts.rs`, the same `scripts.md` format).

Checked in the release build against a local fake OpenAI server: the real key arrived in the header and the placeholder never left the app; a key echoed in an error body shows as `***`; the pane (Ctrl+Shift+A) streamed a reply with Markdown and token counts. With the user's real Claude key, stored by Electron, the connection test listed the models. Tool calls go through the store unchanged (unit test with an immediate tool result). Checked by hand afterwards: chats with the real provider work in the Tauri build.

The installer grew from 2.43 to 2.61 MiB.

### Updates (2026-12-17)

Ported on tauri-plugin-updater 2.14.1 (native TLS, no zip). `src-tauri/src/updater.rs` keeps Electron's behaviour and `UpdateState`, so the store, the update dialog and the top bar are unchanged: the first check 5 s after start, then every 4 h; a new version is only announced; "Download and install" downloads it (progress in percent), then the app ends its pwsh sessions, waits for them to exit (pwsh holds the bridge dll; up to 10 s each), starts the NSIS installer in passive mode and exits, and the installer starts the new version. Quitting with a downloaded update installs it. `PWSHCMD_UPDATE_URL` (a folder with `latest.json`) is honoured as in Electron: any https URL in a dev build, only loopback in a release build; plain http only on loopback.

The trust differs from Electron's. electron-updater installs only a file signed by the publisher name in `app-update.yml` (Authenticode); Tauri's updater installs only a file whose minisign signature matches the public key built into the app (`plugins.updater.pubkey`). The key pair is ours: the private half signs each release in CI (`TAURI_SIGNING_PRIVATE_KEY`), and losing it means installed apps accept no further update. Authenticode signing stays, for SmartScreen and for winget.

Feed: `pwshCommander-releases/win-x64-tauri/latest.json` (version, URL, signature) next to `pwshCommander-Tauri-Setup-<version>.exe`, written by `scripts/tauri-feed.ts`. Release: `.github/workflows/release-tauri.yml`, run by hand from `main` (the `signing` environment allows no other branch): tests, `tauri build` with `createUpdaterArtifacts` and `bundle.windows.signCommand` → `scripts/tauri-sign.ps1` (Artifact Signing, same account and profile as Electron), a signature check, the feed as an artifact and, if asked, uploaded. `release.yml` and Electron's feed are untouched. First CI runs: see below.

Checked locally: versions 0.0.1 and 0.0.2 built and signed with a test key; the installed 0.0.1, pointed at a loopback feed, found 0.0.2 after 5 s and opened the update dialog; "Download and install" fetched it, the app closed after 4 s, and 0.0.2 ran from the same folder with its pwsh (Windows' uninstall entry also said 0.0.2). An installer altered by one byte was refused ("The signature verification failed") and nothing ran.

Open: the first upload of the feed (with the first real release); the winget manifest for the Tauri installer; and moving Electron users over. The Tauri app installs per user into its own folder (`%LOCALAPPDATA%\pwshCommander (Tauri)`), so the switch needs one last Electron release whose `latest.yml` points at an installer that installs the Tauri build and removes the Electron one. Both builds share `%APPDATA%\pwshCommander` and `secrets.json`, so settings, keys and agent keys carry over.

### First CI runs (2026-12-17)

`release-tauri.yml` ran from `main` with version 0.0.1 and the upload off. The fifth run passed ([49955674476](https://github.com/zemires/zemires-pwshCommander/actions/runs/49955674476)). Each failure before it was fixed by a one-file change to the workflow:

1. #126: the Rust tests failed because the crate's build script checks that the bundle's resources exist. The bridge is now built first.
2. #127: Tauri splits a string `signCommand` at spaces and passes quotes on literally, so pwsh got a broken script path; the installer's name has spaces too. The workflow now writes the object form (`{cmd, args}`), which passes each argument whole.
3. #128 and #129: the check found the app exe unsigned, though the log showed it signed. Tauri patches the exe, signs it and packs it into the installer, then restores `target/release`'s exe to its unpatched, unsigned state (shown locally by hashing the file at signing and after the build). The check now unpacks the exe from the installer with 7-Zip, and `tauri-sign.ps1` verifies each file right after signing it.

What the passing run showed:

- `signCommand` signs every file Tauri hands it: the app exe, the bridge and Azure dlls, NSIS's plugin dlls, the uninstaller (a `nst*.tmp`) and the installer. Each is Valid, signed by CN=zemires GmbH and timestamped.
- The updater's `.sig` is written after the installer's Authenticode signing, as it must be. The minisign signature in `latest.json` matched the downloaded installer against the app's public key (checked with `minisign-verify`, the crate the updater uses), and a copy with one byte changed was refused.
- The artifact `update-feed-win-x64-tauri` holds `latest.json` (0.0.1, URL under `public.zemires.io/pwshCommander-releases/win-x64-tauri/`) and `pwshCommander-Tauri-Setup-0.0.1.exe` (2.8 MB).

### Viewer windows (2026-12-17)

Ported (#84, Alt+F3 and the viewer's detach button). `src-tauri/src/viewer.rs` opens the app's page with `#viewer` in a window of its own (`viewer-<n>`), over the app window and offset per open viewer, titled with the file's name; the content is checked as Electron's `ipcGuard.viewerContent` does (text, or media only from `http://pcmedia.localhost/`; known colour tokens). The window asks for its content (`viewer_content`); its refresh button reads the same file again through the active session (`viewer_request`: only `read` and `media`, only of that path) and the page builds the new content with the shared `loadViewer`, as Electron main does. Esc closes it through Rust, because WebView2 ignores `window.close()` for a window no script opened. Closing the app window closes every viewer. `viewer_open` is async: building a window in a synchronous command deadlocks on Windows.

What a viewer window may call is enforced by Tauri's ACL, which the app did not use before: `build.rs` declares every command (`AppManifest`), `capabilities/main.json` allows the app window all of them but the viewer's own, and `capabilities/viewer.json` allows `viewer-*` windows only `viewer_content`, `viewer_request`, `viewer_close`, `set_title` and `clipboard_write_text`. A unit test in `lib.rs` keeps `build.rs`, `generate_handler!` and both capabilities in step, so a new command has to be added to `build.rs` and `main.json`.

Checked in the release build: a script opened in a viewer window with its find text marked, the refresh button showed the file after it changed, a PNG showed through pcmedia, Esc closed a viewer, and closing the app window closed the other viewer and ended the app. From a viewer window, `bridge_request`, `config_raw` and `viewer_open` were refused by the ACL and `viewer_request` for another file or op was refused by Rust; the app window was refused `viewer_content`.

### Argument checks, notices and the installer check (2026-12-17)

**Argument checks** (`src-tauri/src/guard.rs`, as `ipcGuard.ts`): `save_config_raw` keeps only `DEFAULT_CONFIG` settings whose value has the default's type, a choice setting (`agentDock`, `toolbarStyle`, `syntaxTheme`) only one of its values, and `agent` as `parseAgentConfig` gives it; a wrong type refuses the whole save. The defaults, choices, provider kinds and agent limits come from `src-tauri/config-defaults.json`, which a unit test keeps equal to the TypeScript. Terminal sizes (1–10 000), selection snapshots, icon requests, overwrite answers (a 32-digit question id, a known answer) and plugin dialog arguments (a hex id; string, number and boolean values) are checked and rebuilt with only their known fields. The page no longer writes keys.ps1 or the default config.json: `keys_read`/`keys_write` are gone, Rust creates the user's keys.ps1 before each session and when it is opened (`files.rs` `ensure_keys`: the template read from `keysfile.ts` at compile time, legacy config.json keys, an old full copy moved aside), and writes a missing config.json with the defaults. Checked in the release build from the page: an `editor` of the wrong type, `keys_write`, a malformed overwrite answer and a terminal of 0 columns were refused; a save of the whole current config went through unchanged.

**Notices** (`pnpm notices:tauri` → `resources/THIRD_PARTY_NOTICES.tauri.txt`, bundled as `THIRD_PARTY_NOTICES.txt`, 735 KB): the page's npm packages (the renderer's and `@tauri-apps/api`), the 304 Rust crates reachable from `src-tauri` through normal dependencies on x86_64-pc-windows-msvc (`cargo metadata`, no extra tool; each distinct license text once, with the crates that ship it), ConPTY's MIT license (Windows Terminal), the font, and a note that WebView2 is part of Windows. `release-tauri.yml` fails when the file is stale. Six crates publish no license file (alloc-stdlib, clipboard-win, selectors, webview2-com, webview2-com-macros, webview2-com-sys): they are listed with their stated license and repository; their texts still have to be added by hand before a release. The About dialog shows "Tauri … · WebView2 …" as runtime and the Tauri list (`AppInfo.tauri`), without the Chromium button.

**Installer check** (`src-tauri/nsis/hooks.nsh`): Electron's check and page, unchanged in substance: pwsh 7.4.6 or later through `cmd.exe`, a page with the download link, the winget command and "Check again" (which also tries the Store alias and `Program Files\PowerShell\7`). Tauri includes the hooks file before its page list, so the page declared there comes first, as electron-builder's; silent and passive (`/P`, the updater) runs skip it. Checked with the built installer: with no pwsh on PATH the page showed "PowerShell 7 (pwsh.exe) was not found", and "Check again" found 7.7.1 in Program Files; with pwsh on PATH setup opened on its Welcome page. A passive run without pwsh was not tried.
### Recommendation (2026-12-16)

**Go, risky pieces first.** At under a week of work the cost no longer outweighs the gain:

- **Gains:** a 2.4 MB installer instead of 118 MB, about a fifth less private memory, no slower start or terminal output. For users the download is the visible part; updates already download only changed blocks with Electron.
- **Costs:** about 4–4.5 more working days, and Rust next to TypeScript, C# and PowerShell. In return the app no longer follows Electron's major release every 8 weeks and its security releases; WebView2 gets Chromium's fixes with Windows.
- **Risk that stays:** WebView2 updates outside our releases. Drops no longer depend on a Chromium quirk: they are WebView2's own, as in Electron.

Order:

1. **Risky pieces first:**
   - The update path: done (see "Updates"), checked locally and built signed by CI from `main` (see "First CI runs").
   - Drops: done (see "Drops"); classic Outlook is left to check by hand.
2. **If both work:** port the rest (CI, docs, see "What is left"), move Electron users over with a last Electron release, then release the Tauri build as the next minor version.
3. **If either hits a wall:** stop, stay on Electron, and keep this branch as the reference. Little is lost.

Pull request #120 is open for review (2026-12-17).
