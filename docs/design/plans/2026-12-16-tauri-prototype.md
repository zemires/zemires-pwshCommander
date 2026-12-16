# Tauri 2 prototype Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Find out, with numbers and a running app, whether pwshCommander should move from Electron 45 to Tauri 2: a Tauri build that boots the unchanged React renderer, runs real pwsh sessions with the bridge, lists and operates on files, and is measured against the Electron build.

**Architecture:** The renderer only talks to the platform through `window.pc` (`PcApi` in `src/shared/ipc.ts`, ~70 members). The prototype keeps the renderer, the bridge (C#, `init.ps1`) and the NDJSON pipe protocol unchanged, and replaces Electron main + preload with a Rust core (`src-tauri/`) plus a TypeScript shim that implements `PcApi` over Tauri `invoke`/`Channel`/events. Only the core path is ported (sessions, PTY, bridge requests and events, config/session files, the Windows integrations that decide feasibility); the rest is stubbed and inventoried. Electron stays the shipping app; both builds live side by side on the branch.

**Tech Stack:** Tauri 2 (WebView2), Rust stable (tokio, serde, `windows` crate; an own ConPTY wrapper, see Task 3), `@tauri-apps/api` 2, `@tauri-apps/cli` 2, Tauri plugins `dialog`, `opener`, `clipboard-manager`, `drag` (crabnebula `tauri-plugin-drag`), Vite 8 + React 19 (as now).

**Spec:** none written; this plan carries its own context (below). If the prototype says "go", the full migration gets a spec in `docs/design/specs/` first.

## Context: what Electron gives us today

| Electron piece | Where | Tauri 2 counterpart | Risk |
|---|---|---|---|
| `node-pty` ConPTY with `useConptyDll: true` (bundled newer conpty.dll/OpenConsole) | `session.ts` | `portable-pty` (kernel32 ConPTY) — or load the same `conpty.dll` via `windows` crate | **High**: PSReadLine/VT behaviour, resize, the bridge's `WriteConsoleInput` wake chord (`Native.cs`) must keep working |
| Named-pipe server, NDJSON, `hello` + `term.pid` check, timeouts (`REQUEST_TIMEOUTS`) | `session.ts` | `tokio::net::windows::named_pipe::ServerOptions` (`first_pipe_instance(true)`), `GetNamedPipeClientProcessId` | Medium |
| PTY output coalesced to one IPC per tick | `index.ts:231` | `tauri::ipc::Channel<…>` per session, flushed on a 4–8 ms timer | Medium (throughput is the point of the test) |
| `ipcMain.handle` + `ipcGuard.ts` (sender URL check, argument parsing) | `index.ts`, `ipcGuard.ts` | Commands with typed `serde` args; capabilities allow only the main window; viewer windows get their own capability | Low |
| `contextBridge` preload (`window.pc`) | `src/preload/index.ts` | `src/renderer/src/platform/tauri.ts` shim installed before `store.init()` | Low |
| `webUtils.getPathForFile` (paths of dropped files per element) | `Panel.tsx:85`, `Terminal.tsx:307` | Window-level `onDragDropEvent` (paths + position) and hit-testing the element under the point; HTML5 `dataTransfer.files` carries no path in WebView2 | **High**: virtual-file drops (Outlook) and move/copy `dropEffect` handling change |
| `webContents.startDrag` (drag out) | `index.ts` | `tauri-plugin-drag` (`startDrag({item, icon})`) | Medium |
| `pcmedia:` protocol with HTTP ranges | `media.ts` | `register_asynchronous_uri_scheme_protocol("pcmedia", …)` → `http://pcmedia.localhost/…` on Windows; CSP changes | Medium |
| HWND for `shellMenu`/`properties` (`getNativeWindowHandle`), screen point → physical px | `index.ts` | `WebviewWindow::hwnd()`, `scale_factor()` | Low |
| `safeStorage` (DPAPI) secrets | `agent/secrets.ts` | `CryptProtectData` via `windows` crate (same file format not required) | Low |
| `electron-updater` generic feed, `publisherName` check | `updater.ts` | `tauri-plugin-updater` (minisign signature + own JSON feed) | Medium; **out of prototype scope** |
| Agent (providers, SSE, GitHub device flow), 1.4k lines of Node | `src/main/agent/` | Rust port **or** keep in renderer-safe TS behind Rust `fetch` | High effort; **out of prototype scope** |
| Viewer windows (`#viewer`) | `index.ts` | `WebviewWindowBuilder` with `#viewer` URL | Low; out of scope |
| electron-builder NSIS + `installer.nsh` (pwsh 7.4.6 check) | `electron-builder.yml` | Tauri NSIS bundler, `bundle.windows.nsis.installerHooks` | Medium |
| Integration tests drive `PwshSession` from vitest | `session.int.test.ts` (3.6k lines) | Keep vitest tests against Node (Electron path) for now; Rust session gets its own `cargo test` with real pwsh | Decision for the full migration |

## Global Constraints

- The Electron build must keep working unchanged on the branch: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:int` stay green after every task.
- No change to the bridge, `init.ps1`, `src/shared/protocol.ts` or the pipe protocol. If the prototype needs one, stop and record it in the report instead.
- The renderer changes only in `src/renderer/src/platform/` and the one line in `main.tsx` that installs the shim; no `@tauri-apps/*` import outside `platform/`.
- Pin exact versions (no `^`/`~`) in package.json and `Cargo.toml` (`=x.y.z`).
- Tauri identifier `io.zemires.pwshcommander.tauri` (separate from the Electron AppUserModelID, so both can be installed); product name `pwshCommander (Tauri)`.
- The prototype reads and writes the same `%APPDATA%\pwshCommander` files as Electron (config.json, session.json, keys.ps1). Back up config.json before driving it (see memory: test runs write the real config).
- Env vars passed to pwsh are exactly those in `session.ts:97-108`.
- Request timeouts: 30 s default, none for `run`, `cd`, `shellMenu`, others as `REQUEST_TIMEOUTS` in `session.ts:44-61`.
- Renderer ops accepted from the webview: exactly `RENDERER_OPS` (`list`, `drives`, `read`, `dirSize`, `run`, `cd`, `media`, `jobStop`, `clipboard`).
- Spec/plan files in `docs/design/`; the report goes to `docs/design/specs/2026-12-16-tauri-prototype-report.md`.

## Review Focus

1. **Heavy terminal output** (`1..200000 | % { $_ }`, `Get-ChildItem C:\Windows -Recurse`): expected to stay responsive, no dropped or reordered bytes, UTF-8 split across chunks intact (emoji, `ü`). Test in Task 3 (chunk boundary) and the benchmark in Task 8.
2. **Bridge wake chord while PSReadLine waits**: a panel `cd` while the prompt is idle must run without the user pressing a key; under a different ConPTY this is the most likely silent failure. Integration test in Task 3.
3. **pwsh exits or the bridge disconnects** (`exit` typed, pwsh killed): pending requests reject with `bridge disconnected`, the tab closes, no Rust panic. Test in Task 3.
4. **Paths with spaces, `[ ]`, non-ASCII and UNC** in drag-in/drag-out and `pcmedia:` URLs: expected to arrive unchanged. Tests in Tasks 6 and 7.
5. **High-DPI / multi-monitor** shell menu placement: the menu opens at the click point at 150 % scaling. Manual check in Task 6.

---

## File Structure

- `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/main.json`
- `src-tauri/src/main.rs` — builder, plugins, state, command registration
- `src-tauri/src/pty.rs` — ConPTY wrapper (spawn, write, resize, read loop, exit)
- `src-tauri/src/pipe.rs` — named-pipe server, NDJSON framing, client pid check
- `src-tauri/src/session.rs` — `PwshSession`: pipe + PTY, pending requests, timeouts, events
- `src-tauri/src/sessions.rs` — session map, active id, commands `start`/`session_new`/…
- `src-tauri/src/files.rs` — config.json, session.json, keys.ps1 paths and atomic writes
- `src-tauri/src/shell.rs` — HWND/point for `shellMenu`, drag out, open url/path, browse dialog
- `src-tauri/src/media.rs` — `pcmedia` protocol with ranges
- `src/renderer/src/platform/tauri.ts` — `PcApi` over Tauri; `installTauriApi()`
- `src/renderer/src/platform/tauri.test.ts` — shim tests with `@tauri-apps/api/mocks`
- `src/renderer/src/platform/dragDrop.ts` — window drag-drop events → element hit test
- `vite.tauri.config.ts` — renderer-only Vite config (root `src/renderer`, `@shared` alias, out `out/tauri`)
- `scripts/bench.ps1` — startup/RSS/throughput measurement for both builds
- `docs/design/specs/2026-12-16-tauri-prototype-report.md` — results and go/no-go

---

### Task 1: Electron baseline numbers

**Files:**
- Create: `scripts/bench.ps1`
- Create: `docs/design/specs/2026-12-16-tauri-prototype-report.md` (baseline section only)

**Interfaces:**
- Produces: `pwsh scripts/bench.ps1 -Exe <path> [-Installer <path>] [-Runs 5]` printing JSON `{ coldStartMs, idleRssMb, idlePrivateMb, ptyThroughputMs, ptyBulkMs, installerMb, unpackedMb, … }`.

- [ ] **Step 1: Implement `scripts/bench.ps1`.** The bridge must not change, so everything is measured from outside:
  - Cold start: process launch until the main window's title (`(Get-Process -Id …).MainWindowTitle`, polled every 20 ms) changes from "pwshCommander" to a folder, which happens once the first listing is in.
  - RSS: sum of `WorkingSet64` over the app's process tree (Electron: the `pwshCommander.exe` processes; Tauri: the exe plus its `msedgewebview2.exe` children), not counting `pwsh.exe`; sampled 10 s after start.
  - Throughput: the script temporarily installs a `%APPDATA%\pwshCommander\startup.ps1` (backing up any existing one and config.json, restoring both at the end) that runs `(Measure-Command { 1..200000 | % { $_ } | Out-Host }).TotalMilliseconds` and writes it to `%TEMP%\pc-bench.json`; output goes to the app's terminal, so it measures the PTY → webview path.
  - Sizes: installer file size and the unpacked/installed folder size.
- [ ] **Step 2: Run on `pnpm dist` output** (`dist/win-unpacked/pwshCommander.exe`, 5 runs) and record median values in the report's "Electron baseline" table, with machine, Windows build, and pwsh version.
- [ ] **Step 3: Commit** `docs: Electron baseline for the Tauri prototype`.

### Task 2: Tauri scaffold that shows the renderer

**Files:**
- Create: `src-tauri/*` (Cargo.toml, build.rs, tauri.conf.json, capabilities/main.json, src/main.rs), `vite.tauri.config.ts`
- Create: `src/renderer/src/platform/tauri.ts` (stub: every member rejects/returns no-op with `console.warn('tauri: <name> not ported')`)
- Modify: `src/renderer/src/main.tsx` (install shim when `'__TAURI_INTERNALS__' in window`)
- Modify: `package.json` (devDependencies `@tauri-apps/cli`, `@tauri-apps/api`, plugin JS packages; scripts `tauri:dev`, `tauri:build`)
- Modify: `.gitignore` (`src-tauri/target`, `out/tauri`)

**Interfaces:**
- Produces: `installTauriApi(): void` (sets `window.pc`); `pnpm tauri:dev` runs `pnpm bridge`, the Vite dev server on 5174 and the Tauri window.

- [ ] **Step 1: `tauri.conf.json`:** `build.frontendDist = "../out/tauri"`, `devUrl = "http://localhost:5174"`, one window `main` 1400×900, `decorations: true`; `app.security.csp` = the CSP from `src/renderer/index.html` with `pcmedia:` replaced by `http://pcmedia.localhost`; `bundle.resources` maps `resources/bridge`, `resources/keys.ps1`, `resources/plugins`, `resources/agent`, `resources/icon.png` to the same relative names (so `resource_dir()` mirrors Electron's `process.resourcesPath`); `bundle.windows.webviewInstallMode = { type: "downloadBootstrapper" }`; icon `resources/icon.ico`.
- [ ] **Step 2: Capabilities:** `main.json` for window `main` only: `core:default`, plus the app's own commands as they are added. No `fs`/`shell` plugins. (Done: the plugin permissions moved to Task 6, where the plugins are first used.)
- [ ] **Step 3: Vite config:** root `src/renderer`, `@vitejs/plugin-react`, alias `@shared`, `server.port 5174 strictPort`, `build.outDir ../../out/tauri`.
- [ ] **Step 4: Run `pnpm tauri:dev`.** Expected: the window opens, the App renders (empty panels, the stub warnings in devtools). Also run `pnpm typecheck` and `pnpm test` — green. (Done. Tauri applies `app.security.csp` only to bundled assets, not to `devUrl`, so the CSP check moved to Task 8's release build. Vite forwards the page's `console.*` to the dev log, which is the easiest way to read it.)
- [ ] **Step 5: Commit** `feat(tauri): scaffold window with the existing renderer`.

### Task 3: Rust pwsh session (PTY + bridge pipe)

**Files:**
- Create: `src-tauri/src/pty.rs`, `src-tauri/src/pipe.rs`, `src-tauri/src/session.rs`
- Test: `src-tauri/tests/session.rs` (needs `pwsh` on PATH and `pnpm bridge` output; marked `#[ignore]` unless `PWSHCMD_INT=1`)

**Interfaces:**
- Consumes: resource paths from Task 2 (`resources/bridge/init.ps1`).
- Produces:
  - `SessionOptions { cols: u16, rows: u16, cwd: PathBuf, keys_path, keys_migrated, app_version, plugins_path, shipped_plugins_path: Option<String>, disabled_plugins: Vec<String>, bridge_dir: PathBuf }`
  - `PwshSession::start(opts, on_data: impl Fn(String), on_event: impl Fn(serde_json::Value)) -> Result<Arc<PwshSession>>`
  - `request(&self, op: &str, args: Value) -> Result<Value, String>` (adds `id`, waits for the reply, timeout from `request_timeout(op) -> Option<Duration>`)
  - `notify(&self, msg: Value)` (no id: `sel` snapshots, `overwrite` answers), `write(&self, data: &str)`, `resize(&self, cols, rows)`, `dispose(&self)`.

- [ ] **Step 1: Write the failing tests** in `tests/session.rs`:
  - `hello_arrives`: start in `%TEMP%`; within 20 s `on_event` receives `{"t":"hello", …}` with `cwd` equal to the temp path.
  - `list_request`: `request("list", {"path": <temp dir with a.txt>})` returns entries containing `a.txt`.
  - `cd_while_idle`: after the first `prompt`, `request("cd", {"path": "C:\\Windows", "silent": true})` resolves within 5 s **without any `write`** (the wake chord works under this ConPTY), and a `loc` event follows.
  - `utf8_boundary`: `write("'ü😀' * 5000\r")` — the concatenated `on_data` output contains `ü😀ü😀` with no U+FFFD.
  - `disconnect_rejects`: send a `run` request of `Start-Sleep 30`, then kill pwsh's process (pid from `hello`); the pending request errors with `bridge disconnected` and the exit event `{t:"exit"}` is emitted.
  - `unknown_pid_dropped`: a second client connecting to the pipe whose `hello` carries another `term.pid` is dropped and gets no traffic.
- [ ] **Step 2: Run** `$env:PWSHCMD_INT=1; cargo test --manifest-path src-tauri/Cargo.toml -- --include-ignored` — expected FAIL (types missing).
- [ ] **Done differently:** `portable-pty` 0.9 hard-codes `PSEUDOCONSOLE_INHERIT_CURSOR | RESIZE_QUIRK | WIN32_INPUT_MODE`; with inherit-cursor ConPTY sends `ESC[6n` and blocks pwsh until a terminal answers (no hello in the tests), and it looks up unprefixed names in a sideloaded conpty.dll, which exports `Conpty*`. `pty.rs` is therefore an own wrapper on the `windows` crate that does what node-pty's `conpty.cc` does: flags 0, `STARTF_USESTDHANDLES` with no handles, no handle inheritance, `ConptyReleasePseudoConsole` after `CreateProcessW`, and `SessionOptions.conpty_dll` choosing node-pty's conpty.dll (tests default to `node_modules/node-pty/third_party/conpty/1.23.251008001/win10-x64`) or kernel32's. The hello's pid is top-level (`{t:'hello', pid}`), and requests spread their args (`{t:'req', id, op, ...args}`). Original step, for reference:
- [ ] **Step 3: Implement `pty.rs`** with `portable-pty` (`native_pty_system()`, `CommandBuilder` with the env of `session.ts:97-108`, `TERM`-like name `xterm-256color` not needed on Windows). Read loop on a blocking thread with an incremental UTF-8 decoder (keep trailing incomplete bytes for the next chunk). **If `cd_while_idle` fails** with kernel32 ConPTY, switch `pty.rs` to load `conpty.dll` + `OpenConsole.exe` copied from `node_modules/node-pty/third_party/conpty/<ver>/win10-x64` (bundle them as resources) via `CreatePseudoConsole` from that dll, and note it in the report.
- [ ] **Step 4: Implement `pipe.rs`**: pipe name `\\.\pipe\pwshcmd-<uuid>`, `first_pipe_instance(true)`, reconnect loop (one client at a time, a new server instance after a disconnect), line framing over `BufReader::lines`, `GetNamedPipeClientProcessId` logged; the `hello.term.pid` check lives in `session.rs` (send nothing before a matching hello).
- [ ] **Step 5: Implement `session.rs`**: `pending: Mutex<HashMap<String, oneshot::Sender<Result<Value,String>>>>`, ids `r<n>`, timeouts per the Global Constraints table, `reject_all("bridge disconnected")` on close.
- [ ] **Step 6: Run the tests** (same command) — expected PASS for all six.
- [ ] **Step 7: Commit** `feat(tauri): pwsh session over ConPTY and the bridge pipe`.

### Task 4: Sessions, PTY streaming and bridge IPC in the shim

**Files:**
- Create: `src-tauri/src/sessions.rs`
- Modify: `src-tauri/src/main.rs`, `src/renderer/src/platform/tauri.ts`
- Test: `src/renderer/src/platform/tauri.test.ts`

**Interfaces:**
- Consumes: `PwshSession` (Task 3).
- Produces Tauri commands (snake_case in Rust, called from the shim):
  - `start(cols: u16, rows: u16, out: Channel<PtyChunk>, events: Channel<SessionEvent>) -> u32` (disposes old sessions, creates session 1 in home)
  - `session_new(cols, rows, cwd: String, command: Option<String>) -> u32`, `session_close(id: u32)`, `session_activate(id: u32)`
  - `pty_write(id: u32, data: String)`, `pty_resize(id: u32, cols: u16, rows: u16)`
  - `bridge_request(op: String, args: Value) -> Value` (rejects ops not in `RENDERER_OPS`)
  - `set_selection(snapshot: Value)` (→ active session `notify`)
  - `overwrite_answer(session: u32, ask: String, answer: String)`, `dialog_request(session: u32, op: String, args: Value) -> Value`
  - `PtyChunk { id: u32, data: String }`, `SessionEvent { id: u32, e: Value }`
- Shim: `start`, `newSession`, `closeSession`, `activateSession`, `ptyWrite`, `ptyResize`, `onPtyData`, `request`, `setSelection`, `onEvent`, `overwriteAnswer`, `dialogRequest` map to the above; `onPtyData`/`onEvent` subscribe to listener sets fed by the two channels created in `start`.

- [ ] **Step 1: Write failing shim tests** with `mockIPC` from `@tauri-apps/api/mocks`: `request('list', {path:'C:\\'})` invokes `bridge_request` with `{op:'list', args:{path:'C:\\'}}`; `onPtyData` callback receives `(2, 'x')` when the mocked `start` channel posts `{id:2,data:'x'}`; the unsubscribe function stops delivery; `ptyWrite(1,'a')` invokes `pty_write` with `{id:1,data:'a'}`.
- [ ] **Step 2: Run** `pnpm exec vitest run src/renderer/src/platform/tauri.test.ts` — FAIL.
- [ ] **Step 3: Implement** `sessions.rs` (map + active id in `tauri::State<Mutex<…>>`; PTY output buffered per session and flushed to the channel every 8 ms or at 64 KiB, matching Electron's one-message-per-tick coalescing; on exit drop the session and emit `{t:'exit'}`) and the shim members.
- [ ] **Step 4: Run the shim tests** — PASS. **Manual:** `pnpm tauri:dev` (after backing up config.json): the terminal shows the pwsh banner line, typing works, Ctrl+N opens a second tab, `exit` closes it.
- [ ] **Step 5: Commit** `feat(tauri): sessions, terminal streaming and bridge requests`.
- [x] **Done differently:**
  - `start` returns `{home, configPath, id}`, as Electron's does: `store.init` reads `home`.
  - `set_selection(active, other)` takes the two snapshots, as `PcApi.setSelection` does.
  - `overwrite_answer` and `dialog_request` take `id`.
  - `dialog_request` admits only `dialogPreview`, `dialogOk` and `dialogClose`.
  - The shim takes an injectable `Transport` (`invoke` + `channel`) instead of `mockIPC`. Vitest runs in `node`, with no `window`.
  - Every `invoke` is its own request, and WebView2 does not promise their order, so `ptyWrite` sends one write per session at a time and appends whatever is typed meanwhile; `setSelection` keeps only the latest snapshot.
  - Output coalescing is one `Channel` message per tokio scheduler turn (`yield_now`), the closest match to `setImmediate`, instead of 8 ms / 64 KiB.
  - `resource_dir()` is a `\\?\` path, in which Windows does not resolve `..` (init.ps1 finds `bridge\..\keys.ps1`), so `sessions::plain_path` strips the prefix.
  - node-pty's conpty folder is bundled as the `conpty/` resource and used when present, else kernel32's ConPTY.
  - Manual check passed:
    - the banner shows
    - typing works
    - a panel `cd` moves the prompt
    - Ctrl+N opens a tab
    - `exit` closes it
  - Pasting into the terminal (Ctrl+V → `navigator.clipboard.readText`) did nothing in WebView2. That is left for Task 6's clipboard work.

### Task 5: Config, session state and keys files

**Files:**
- Create: `src-tauri/src/files.rs`
- Modify: `src-tauri/src/main.rs`, `src/renderer/src/platform/tauri.ts`, `tauri.test.ts`

**Interfaces:**
- Produces commands: `config_raw() -> Value` (config.json parsed, `{}` if missing), `save_config_raw(patch: Value)` (merges keys into the raw file, atomic write), `last_paths_raw() -> Value`, `save_last_paths(value: Value)`, `keys_path() -> String` (user keys.ps1, created from `USER_KEYS_TEMPLATE` passed by the shim on first call), `open_path(kind: "config"|"keys"|"plugins")`, `about() -> {version, …}`.
- Shim: `getConfig` = `mergeConfig(await invoke('config_raw'))` and `saveConfig` filters with the same rules as `ipcGuard`'s `saveConfig` (only `DEFAULT_CONFIG` keys with the default's type) **before** invoking. `lastPaths` = `parseLastPaths(raw)`. This keeps `src/shared/config.ts`/`ipc.ts` as the one source; the full migration would move the filter into Rust (noted in the report).

- [ ] **Step 1: Failing tests:** Rust unit tests in `files.rs`: `write_atomic` leaves no `.tmp` and replaces content; falls back to in-place write when the target is read-locked (open it with `share_mode(0)` in the test). Shim test: `saveConfig({fontSize: 'x', listFontSize: 14, bogus: 1})` invokes `save_config_raw` with exactly `{listFontSize: 14}`.
- [ ] **Step 2: Run** `cargo test files` and the vitest file — FAIL.
- [ ] **Step 3: Implement** (`%APPDATA%` via `dirs::config_dir()`; write `<file>.tmp` then `std::fs::rename`; on `PermissionDenied` write in place). Pass `keys_path`, `app_version`, plugin paths and `disabled_plugins` into `SessionOptions` as Electron's `index.ts` does.
- [ ] **Step 4: Run tests** — PASS. **Manual:** panels open the last folders from session.json; F-key bar, toolbar and context menu come from keys.ps1; Settings → Save writes config.json and Electron still reads it.
- [ ] **Step 5: Commit** `feat(tauri): config, session state and keys.ps1`.
- [x] **Done differently:**
  - `files.rs` only reads and writes. The keys.ps1 rules (`isOldFullCopy`, `buildUserKeys`) stay in TypeScript: the shim's `ensureKeys` runs before `start`/`newSession` through `keys_read() -> Option<String>` and `keys_write(text, backup) -> Option<String>` (the backup path, also handed to the next session as `keys_migrated`). There is no `keys_path(template)`.
  - The folder is `%APPDATA%\pwshCommander` from the environment, as Electron's `appData`, instead of `dirs::config_dir()` (no extra crate).
  - `saveConfig` filters with `configPatch` imported from `src/main/ipcGuard.ts`, which is pure (it imports only `src/shared`), so the rules exist once. Electron's renderer build now carries an unused 21.5 kB `tauri` chunk.
  - serde_json gets `preserve_order`, so saving keeps the user's key order in config.json, as `JSON.stringify` does.
  - `open_path` (config, keys, plugins) and `about` move to Task 6, which brings the opener plugin.
  - Manual check passed:
    - both panels opened their folders from session.json
    - toolbar, F-key bar and context menu come from the shipped and user keys.ps1 and the user's plugins
    - Settings → Save kept every value and the key order, and added the two settings the file lacked with their defaults, as Electron's Save does
    - session.json was written back byte for byte

### Task 6: Windows integration spikes (icons, shell menu, drag out, clipboard, dialogs)

**Files:**
- Create: `src-tauri/src/shell.rs`
- Modify: `src-tauri/src/main.rs`, `src/renderer/src/platform/tauri.ts`

**Interfaces:**
- Produces commands: `icons(reqs: Vec<IconRequest>) -> Value` (bridge `icons` op on the active session), `shell_menu(paths: Vec<String>, x: f64, y: f64, verb: Option<String>) -> Value` (converts the CSS point to physical screen pixels with the window's `inner_position()` + `scale_factor()`, adds `hwnd` from `window.hwnd()`, sends the bridge `shellMenu` op), `start_drag(paths: Vec<String>)` (via `tauri-plugin-drag`, icon `resources/icon.png`; rejects non-absolute paths), `browse_path(folder: bool, start: String) -> Option<String>` (dialog plugin), `open_url(url: String)` (http/https only, opener plugin).
- Shim: `icons`, `shellMenu`, `startDrag`, `browsePath`, `openUrl`, clipboard text through `clipboard-manager`.
- Capabilities (`src-tauri/capabilities/main.json`): add `dialog:allow-open`, `opener:allow-open-url` (http/https scope), `clipboard-manager:allow-write-text`, `clipboard-manager:allow-read-text`, `drag:default`; crates `tauri-plugin-dialog =2.9.0`, `tauri-plugin-opener =2.7.3`, `tauri-plugin-clipboard-manager =2.5.0`, `tauri-plugin-drag =2.2.0` (npm `@crabnebula/tauri-plugin-drag 2.1.0`); new npm packages go into `BUILD_ONLY` in `scripts/notices.ts`.

- [ ] **Step 1: Failing Rust unit test** for the pure point conversion `to_screen_px(css: (f64,f64), inner_pos: (i32,i32), scale: f64) -> (i32,i32)`: `((100.0, 50.0), (200, 300), 1.5)` → `(350, 375)`.
- [ ] **Step 2: Run** `cargo test to_screen_px` — FAIL; implement; PASS.
- [ ] **Step 3: Implement the commands and shim members.**
- [ ] **Step 4: Manual checks, results into the report:** icons show for `.exe`/`.lnk`; Shift+F10 / Shift+right click opens the Explorer menu at the pointer at 100 % and 150 % scaling, a submenu (Send to) works, "properties" opens; dragging a selection with `[x] ü.txt` to Explorer copies it; Ctrl+Shift+C puts paths on the clipboard.
- [ ] **Step 5: Commit** `feat(tauri): shell menu, icons, drag out, dialogs`.
- [x] **Done differently:**
  - The plugins are called from Rust commands, not from the page. Capabilities stay `core:default`, no npm plugin packages are added, and every argument is checked in Rust:
    - `is_absolute_path` follows ipcGuard's `ABSOLUTE_PATH`
    - `is_web_url` allows http(s) only
  - Drag-out uses the `drag` crate (=2.2.0) directly on the main thread; `tauri-plugin-drag` only wraps it. The image is `icon.png` scaled to 32×32 with `image` (=0.25.10, PNG only, already in the tree via the clipboard plugin), as Electron's `getDragIcon` does. The first try used the 512 px file as it is.
  - Clipboard: the renderer calls `navigator.clipboard` directly, and WebView2 refuses `readText`. `installTauriApi` sets own `readText`/`writeText` on `navigator.clipboard` that go to `clipboard_read_text`/`clipboard_write_text`.
  - Also done here (moved from Task 5):
    - `open_user_path(kind, default_text)` for config, keys and plugins
    - `open_notices` ('chromium' is refused: WebView2 is part of Windows)
    - `about`, which fills AppInfo's Electron fields with Tauri's version and WebView2's Chromium version from the user agent
  - `shell_menu` also takes `extended`, as `PcApi.shellMenu` does.

### Task 7: Drop-in and media protocol spikes

**Files:**
- Create: `src/renderer/src/platform/dragDrop.ts`, `src-tauri/src/media.rs`
- Modify: `src/renderer/src/platform/tauri.ts`, `src-tauri/src/main.rs`
- Test: `src/renderer/src/platform/dragDrop.test.ts`, Rust tests in `media.rs`

**Interfaces:**
- Produces: `dropTargetAt(x: number, y: number, doc: Document): { kind: 'panel', side: 'left'|'right', dir?: string } | { kind: 'terminal' } | null` (uses `elementFromPoint` and the existing `data-*`/class markers of panel rows and `.terminal-host`); `pathForFile` in the shim returns the path recorded from the last native drop event for a `File` of the same name and size, else `''`.
- Produces in Rust: `parse_range(header: &str, len: u64) -> Option<(u64,u64)>` and the `pcmedia` handler answering `206` with `Content-Range`, `Cache-Control: no-store`; the shim's media URLs become `http://pcmedia.localhost/<encoded path>?v=…` (an override of `mediaUrl` applied only in Tauri, inside `platform/`).

- [ ] **Step 1: Failing tests:** `parse_range("bytes=0-", 10)` → `(0,9)`; `("bytes=5-7", 10)` → `(5,7)`; `("bytes=-3", 10)` → `(7,9)`; `("bytes=9-20", 10)` → `(9,9)`; `("bytes=10-", 10)` → `None`. `dropTargetAt` on a jsdom fixture with a left panel row for folder `sub` → `{kind:'panel', side:'left', dir:'sub'}`.
- [ ] **Step 2: Run** — FAIL; implement; PASS.
- [ ] **Step 3: Decide the drop model.** Try first: keep `dragDropEnabled: true` (native paths at window level, `onDragDropEvent` `enter/over/drop` with physical position → divide by `scaleFactor` → `dropTargetAt`), and drive the existing drop badges from `over`. Record in the report what is lost: `dataTransfer.effectAllowed`/`dropEffect` negotiation (move-only sources), Shift-to-move, virtual files (Outlook attachments). If losing them is unacceptable, note the alternative (WebView2 `ICoreWebView2CompositionController` drop handling or a native `IDropTarget` on the window) as a migration item, not prototype work.
- [ ] **Step 4: Manual checks:** F3 on a `.jpg`, a `.mp4` (seek works), and a file in a folder with `#` and spaces in its name.
- [ ] **Step 5: Commit** `feat(tauri): file drops and the media protocol`.
- [x] **Done differently:**
  - No `dropTargetAt`. `platform/dragDrop.ts` replays Tauri's `enter/over/drop/leave` as DOM drag events on the element under the pointer: `dragenter`/`dragover`/`dragleave`/`drop`, and `dragleave` instead of `drop` when the last `dragover` was refused, as a browser does. Each event carries a `DataTransfer` with a `File` per path, so `Panel.tsx` and `Terminal.tsx` keep their own drop code, row targets and badges included. `pathForFile` gives back the path of a `File` the replay made.
  - Chromium keeps `effectAllowed` at `none` on a script-made `DataTransfer` whatever is set, and Panel.tsx then refuses every drop. An own `effectAllowed: 'all'` property on the instance works around it.
  - Shift: the native events carry no modifiers. A `shift_down` command (`GetAsyncKeyState`) is read at each event.
  - `parse_range` clamps a suffix longer than the file (`bytes=-30` of 10 → `(0,9)`). It refuses reversed and multi-part ranges. An open range (`bytes=N-`) is answered with at most 8 MiB, so a seek never reads a whole video into memory. The handler is `register_asynchronous_uri_scheme_protocol`, answered on a thread of its own.
  - `mediaUrl`: `vite.tauri.config.ts` resolves every import of `src/shared/media.ts` to `platform/media.ts`, which re-exports it with its own `mediaUrl`. The Electron bundle keeps `pcmedia://file/`.

### Task 8: Package, measure, report

**Files:**
- Modify: `src-tauri/tauri.conf.json` (`bundle.targets: ["nsis"]`, `bundle.windows.nsis.installerHooks: "nsis/hooks.nsh"`)
- Create: `src-tauri/nsis/hooks.nsh` (only `NSIS_HOOK_PREINSTALL` with a `MessageBox` when `pwsh.exe` is not found through `cmd.exe /c where pwsh` — the full version check port is a migration item)
- Modify: `docs/design/specs/2026-12-16-tauri-prototype-report.md`

- [ ] **Step 0: CSP:** in the release build, check the devtools console for CSP violations and that `ipc:`/`http://ipc.localhost` is allowed (Tauri adds it to the configured policy).
- [ ] **Step 1: Build** `pnpm tauri:build`. Expected: `src-tauri/target/release/bundle/nsis/pwshCommander (Tauri)_0.0.0_x64-setup.exe`; install it on the dev machine and on a clean Windows 11 VM (WebView2 present by default) with PowerShell 7 installed.
- [ ] **Step 2: Run** `pwsh scripts/bench.ps1 -Exe <installed Tauri exe> -Runs 5` and fill the comparison table (Electron vs Tauri: installer MB, installed MB, cold start, idle RSS, RSS with 3 sessions, throughput for `1..200000`).
- [ ] **Step 3: Functional checklist** in the report, each ✓/✗ with a note: F5/F6/F7/F8, Ctrl+N tabs, `exit`, Find files (Alt+F7) + list popup, zip browsing, F3 text + highlight, media view, drag out, drop in (files, folder, Outlook attachment), shell menu at 150 %, Ctrl+C/Ctrl+V files, Run as administrator, background job with overwrite question, xterm WebGL renderer active (no fallback warning), IME/AltGr input (`@`, `{`, `\` on a Swiss German layout).
- [x] **Done differently:**
  - CSP: Tauri adds its IPC origins only to an existing `connect-src`, so the policy got `connect-src ipc: http://ipc.localhost`. The release build was checked over WebView2's DevTools port: no devtools in release.
  - Tauri does not follow `document.title`: `followTitle` (shim) and a `set_title` command. bench.ps1 times the start by the title.
  - Throughput: one Channel message per PTY read was 1.8× slower than Electron. `COALESCE_MS` = 4 in sessions.rs gathers output first.
  - No clean VM: installed on the dev machine only. Electron was measured again on the same afternoon. RSS with 3 sessions came from a scratch script (temporary `startup.ps1` with `New-PcSession`).
  - Run as administrator was checked with `PWSHCMD_ADMIN_NOELEVATE=1`; AltGr/IME and drops from Explorer are left for a person.
- [ ] **Step 4: Write the report's decision section:** go / no-go / go-with-conditions, against these criteria: (a) no ✗ in the checklist without a known fix; (b) installer at least 50 % smaller; (c) idle RSS not higher than Electron; (d) PTY bulk-write throughput (`ptyBulkMs`) within 10 % of Electron (the line-by-line number varies ±30 % between launches, see the baseline); (e) effort estimate for the out-of-scope items (agent, updater + signing feed, viewer windows, virtual-file drops, installer pwsh version check, integration tests strategy, notices for Rust crates via `cargo about`), in days.
- [ ] **Step 5: Commit** `docs: Tauri prototype report`.

---

## Out of scope (inventory only, estimated in the report)

Agent (`src/main/agent/`, Rust port vs. Node sidecar), `electron-updater` → `tauri-plugin-updater` and the release workflow's feed/signing, viewer windows, virtual-file drops (`dropFiles.ts`), notices generation for crates, CI changes, replacing `session.int.test.ts`, removing Electron.
