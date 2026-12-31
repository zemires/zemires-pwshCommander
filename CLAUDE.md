# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

pwshCommander: a Windows two-panel file manager (Total Commander style) whose engine is a hosted **PowerShell 7** session.

- Two file panels sit on top, and a real pwsh terminal sits below; the terminal replaces TC's command line.
- **Every UI action runs in that pwsh session** as an ordinary command: copy, move, rename, delete, mkdir, open and edit. Each one is echoed and added to history. Directory listings also come from pwsh (`Get-ChildItem`), so every provider works (FileSystem, Registry, Cert, Env…).
- Selection variables are live in the session: `$sel`, `$selPaths`, `$cur`, `$other`, `$otherPaths`, `$target` (the inactive panel's dir) and `$source`.
- Everything is keyboard-first, with Total Commander's default keys. Performance is a primary requirement.

## Commands

- Toolchain: Node 26+, pnpm, Rust (stable, MSVC) and the .NET 8 SDK.
- `pnpm bridge`: build the C# bridge into `resources/bridge`, the Azure plugin (`plugins/Azure`) into `resources/plugins/Azure`, the S3 plugin (`plugins/S3`) into `resources/plugins/S3` and the SFTP plugin (`plugins/Sftp`) into `resources/plugins/Sftp`. It also runs `pnpm skill`, which builds the agent skill for writing plugins (`skills/`, `docs/plugins.md`, `docs/plugin-sample`) into `resources/skills`. `dev`, `build` and `test:int` run it for you.
- `dotnet test plugins/Azure/PwshCommander.Azure.Tests`: the Azure plugin's unit tests (xunit, fake HTTP handler; no network). `dotnet test plugins/S3/PwshCommander.S3.Tests`: the S3 plugin's (an in-memory S3 that checks every signature, `FakeS3.cs`). `dotnet test plugins/Sftp/PwshCommander.Sftp.Tests`: the SFTP plugin's (no SSH server; the integration tests run one, `tests/fixtures/fakeSftp.ts`).
- `pnpm dev`: `tauri dev`, the app with HMR (Vite on port 5174, `vite.tauri.config.ts`).
- `pnpm build`: `tauri build` → `src-tauri/target/release/pwshCommander.exe` and the installer in `src-tauri/target/release/bundle/nsis/`. Release: push a tag `v<semver>` on a commit of `main`. Packaging, installer hooks, the release workflow, signing, the update feed, automatic updates and `pnpm notices`/SBOM: [docs/architecture/build-and-release.md](docs/architecture/build-and-release.md).
- `pnpm test`: unit tests (vitest): pure renderer and shared logic, next to it (`src/**/*.test.ts`), and the Node-side tests in `tests/` (the agent with a mock HTTP server, notices, SBOM, feed, installer hooks and licence page, toolbar icons).
- `cargo test --manifest-path src-tauri/Cargo.toml`, and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` (CI runs both). `src-tauri/tests/session.rs` drives a real pwsh (ignored by default; `pnpm bridge` first).
- `pnpm test:int`: integration tests (`tests/int/*.int.test.ts`, one file per area). They spawn real `pwsh.exe` under ConPTY with the built bridge through `tests/session.ts` (`PwshSession`, node-pty), the TypeScript twin of `src-tauri/src/session.rs`. Run these after any change to the bridge, `init.ps1` or the session protocol.
  - Each file starts its own session: `useBridgeSession()` (`tests/int/bridgeSession.ts`: a temporary folder with `a.txt`, `it's.txt`, `sub\`) or `usePluginSession()` (`tests/int/pluginSession.ts`: temporary shipped and user plugin folders, `reload`, `evaluate`, `makePlugin`…), whose state the tests import as live bindings (`s`, `dir`, `root`…); the top-level describes of content stores, Azure, S3, SFTP and drops start their own. Shared helpers (`waitFor`, `testsDir`, `hasGit`, `buildMemStore`, `withClipboard`) are in `tests/int/helpers.ts`. A new area gets its own file.
  - Files run in parallel (up to 4 workers, `vitest.int.config.ts`), so a test must not depend on machine-wide state another file changes. What files share is set up once in `tests/int/globalSetup.ts` (the PcMem fixture build), and a test that writes the Windows clipboard and reads it back wraps that in `withClipboard` (a lock across worker processes).
- Single test: `pnpm exec vitest run -t "copies via"`. Add `--config vitest.int.config.ts` for integration tests; one area: `pnpm exec vitest run --config vitest.int.config.ts tests/int/archive` (after `pnpm bridge`).
- `pnpm typecheck`, `pnpm lint` (oxlint), `pnpm lint:ps` (PSScriptAnalyzer over the repository's PowerShell with `PSScriptAnalyzerSettings.psd1`; needs `Install-PSResource PSScriptAnalyzer -Version 1.25.0`).

A running app loads `resources/bridge/PwshCommander.Bridge.dll` (and the Azure plugin's dll) into its pwsh, so stop the app before `pnpm bridge`.

## Architecture

There are two processes (the app and its WebView2), plus the pwsh children:

1. **App** (`src-tauri`, Rust on Tauri 2; `lib.rs` sets up the window, plugins, the commands and the AppUserModelID `ch.zemires.pwshcommander`):
   - `session.rs` (`PwshSession`) spawns `pwsh -NoExit -Command ". '<resources>/bridge/init.ps1'"` under ConPTY (`pty.rs`, with node-pty's bundled conpty.dll/OpenConsole.exe when present, else Windows' own).
   - It also runs a per-session named-pipe **server** (`pipe.rs`, overlapped). The bridge connects back to it using `$env:PWSHCMD_PIPE`.
   - The protocol is newline-delimited JSON, typed in `src/shared/protocol.ts`. On the bridge side, `JsonLines.cs` is the one transport for this pipe and the admin helper's.
   - Every request settles. The app sends nothing on a connection until its `hello` carries our pwsh's pid (else it drops the connection). It rejects all pending requests when the pipe closes, and fails a request after its op's timeout (`request_timeout`: 30 s by default, none for `run`, `cd`, `shellMenu` and `dialogOk`). The bridge (`Engine.Handlers` + `Respond`) answers every request that has an id, also a malformed one (`ok:false`).
   - `sessions.rs` keeps the window's sessions, coalesces PTY output (one message per `COALESCE_MS`) and holds the session commands. The page's API is `window.pc` (`src/shared/ipc.ts` `PcApi`), set by `src/renderer/src/platform/tauri.ts` (`installTauriApi`, before the store starts) over Tauri's `invoke` and channels. Rust commands fail with a plain string; `tauriTransport.invoke` makes it an `Error`, since the page shows `err.message`.
   - The page can type into a full pwsh session, so the app guards it:
     - Tauri's ACL: every app command is declared in `src-tauri/build.rs` and allowed in `capabilities/main.json` (a `lib.rs` test keeps them in step); viewer windows get only `capabilities/viewer.json`. The page gets no plugin permissions: plugins (dialog, opener, clipboard, updater) are called from Rust.
     - `guard.rs` checks the arguments: config patches against `src-tauri/config-defaults.json` (`DEFAULT_CONFIG`, the choice values, provider kinds and agent limits; `platform/tauri.test.ts` keeps it equal to the TypeScript; the page filters first with `@shared/configPatch`), terminal sizes, selection snapshots, icon requests, overwrite answers and dialog arguments.
     - The session request command accepts only `RENDERER_OPS` (`sessions.rs`). `icons` and `shellMenu` are sent by Rust itself, and so is `overwrite` (`overwrite_answer(sessionId, ask, answer)`, to the session that asked, not the active one) and `index` (the answer to an index cmdlet, `answer_index`). A new op the page sends must be added there.
     - The CSP (tauri.conf.json `app.security.csp`) allows only the app's own scripts, IPC and `pcmedia`.
   - `applog.rs` is the app's log (`%LOCALAPPDATA%\pwshCommander\logs`, 30 days). It takes fixed event names and typed values only, so nothing sensitive can get in; never add a way to log free text or an error's message ([docs/architecture/logging.md](docs/architecture/logging.md)).
   - `files.rs` reads and writes config.json, session.json and the user's keys.ps1 in `%APPDATA%\pwshCommander`. Writes are atomic (`write_atomic`: `<file>.tmp`, then renamed over the file; in place only if the rename is refused, e.g. a locked file). It writes a missing config.json with the defaults and creates the user's keys.ps1 (`ensure_keys`, the template read from `src/shared/keysfile.ts` at compile time); the page never sends file text.
   - Also: `shell.rs` (icons, Windows menu, drag out, browse, open URL/files, about, clipboard text), `media.rs` (`pcmedia:`), `viewer.rs`, `drop_target.rs` (drops into the window), `permissions.rs` (Local Font Access for the app's page), `updater.rs`, `search/` (Go to file: the index in a helper process, the same exe with `--search-helper`), `agent/` (keys, HTTP, scripts, instructions).
2. **Page** (`src/renderer`, in WebView2; `window.pc` from `platform/tauri.ts`):
   - `store/` holds all state and every action (TC keymap → action id → PowerShell from `lib/ps.ts`). Components import `store` and the types from `./store` (`store/index.ts`), which puts the modules' functions on the store's prototype as its methods (`Store` is `StoreCore` plus the modules' types):
     - `core.ts` (`StoreCore`): the state, `set`/`setPanel`, `run`, `flash`, dialogs, focus, `syncShell`, `scheduleSelection` and the internal fields.
     - `sessions.ts` (startup, bridge events, session tabs, jobs, updates), `panels.ts` (load/reload, cursor and selection, quick filter/search, sort, rename, item menus), `listPopup.ts`, `goto.ts` (Go to file), `operations.ts` (copy/move, delete, pack/unpack, find, drives and their dialogs), `viewer.ts`, `busy.ts` (actions while a command runs in the terminal), `actions.ts` (`ACTION_TITLES`, the action table, `dispatch`), `types.ts`.
     - Module functions are `export function name(this: Store, …)`, so their bodies read like methods; a new one only needs adding to its module (a new module is added to `MODULES` and the `Store` type in `index.ts`). An export that is not a method (a constant, a function taking the store as an argument) is listed in `NOT_METHODS`; `store/store.test.ts` checks both against the sources.
     - Panels and the list popup share `lib/cursor.ts`, a pure cursor and selection model (moves, toggle, ranges, select to, all, invert; `..` is not selectable).
   - `Panel.tsx` is a hand-rolled virtualized list (fixed-height rows, derived from the list font size).
   - `Terminal.tsx` is xterm.js with the WebGL renderer.
3. **Bridge** (`bridge/PwshCommander.Bridge`, C# `net8.0-windows` with WPF, loaded *inside* the user's pwsh):
   - `init.ps1` is **dot-sourced at global scope** on purpose. Its functions and scriptblocks bind to the user's global session state, so a module `.psm1` would break this.
   - `dsl.ps1` (the keys.ps1 DSL: `Set-PcKey`, `Add-PcCommand`…) and `plugins.ps1` (`$__pcRunStatements`, the statement-by-statement loader, and `__pcImportPlugins`) are dot-sourced by `init.ps1`, by `pool.ps1` (the startup script of every Lister pool runspace) and by the admin helper, so plugins load the same way in all three (see [docs/architecture/plugins.md](docs/architecture/plugins.md)).

Threading rule (the earlier prototype at `D:\lolochristen\pwshTerminal` failed on this): **never touch the main runspace from a non-pipeline thread.** While PSReadLine waits at the prompt, the runspace is busy. The design has two lanes:

- **Main lane** (`Engine.cs` + `init.ps1`), used for `run` and `cd`:
  - Requests are queued.
  - While PSReadLine is reading (tracked by our `PSConsoleHostReadLine` wrapper), the bridge writes the chord `Ctrl+Alt+Shift+F24` into its own console input buffer (`Native.cs`, `WriteConsoleInput`).
  - PSReadLine runs our key handler on the pipeline thread, and that handler drains the queue.
  - `typed` requests run with `RevertLine` / `Insert` / `AcceptLine`, exactly as if the user typed them. The user's partial input is saved and restored afterwards.
  - The reply is sent when the next prompt arrives, with `success = $?`.
  - `silent` requests (`cd` from panel navigation, coalesced) are dot-sourced into `__PwshCmd_OnWake`'s scope and followed by `InvokePrompt()`. That function's own variables are `$__PwshCmd_…`-prefixed (not `$__pc…`, which a keys reload removes from that scope), and it replies with the id it read before running the script, so a script that sets `$r` or `$line` cannot misroute the reply.
  - If a user command is running, requests wait for the next prompt. The page does not let actions get there: it asks the user first (`store/busy.ts`; `run`'s `queue: true` skips that, for the app's own commands).
- **Background lane** (`Lister.cs`): a `RunspacePool` in the same process handles `list`, `drives` and `read`. It never blocks the prompt.
  - It does **not** see PSDrives the user defines in the main session.
- **Selection:** the app pushes `sel` snapshots and the bridge exposes them as `LazyVariable`s (`PSVariable` subclasses computed on read). A `run` carries its own snapshot, pinned until the command ends, so a command that waited never acts on other files.
- **Events back to the app:**
  - `hello`
  - `prompt` (the panels reload, keeping cursor and selection by name)
  - `busy`
  - `loc` (from `LocationChangedAction`; the active panel follows a terminal `cd`)


Sync rules in `store/` (`panels.ts`, `core.ts`):
- Navigating the *active* panel sends `cd`, which keeps pwsh's location on the active panel.
- `shellLocation` is set optimistically, so the resulting `loc` event is a no-op.
- When the shell is in the panel's dir, generated commands use relative names. Selections of more than three items use `$selPaths`.

## Reference

The full developer reference is in `docs/architecture/`. Read the page for the area you are changing before you change it, and update it in the same PR when behaviour, names or files it describes change.

| Page | Covers |
|---|---|
| [build-and-release.md](docs/architecture/build-and-release.md) | Packaging, installer hooks and licence page, release workflow, feed, winget, code signing, CI, automatic updates, notices, SBOM |
| [sessions.md](docs/architecture/sessions.md) | Terminal sessions (tabs): app side, store, switching, tab bar; startup line, `startup.ps1` |
| [keyboard.md](docs/architecture/keyboard.md) | keys.ps1 DSL and loading, scopes, overriding, toolbar, context menus, Windows menu, TC defaults, history, hotlist, quick filter/search, accelerators |
| [ui-behavior.md](docs/architecture/ui-behavior.md) | Window title, title bar, focus reload, mouse, drag and drop (OLE, virtual files), clipboard, `Select-PcItem`, drive space, shortcuts, keys in the terminal |
| [operations.md](docs/architecture/operations.md) | Overwrite questions, command progress, run as administrator, background jobs, archives (zip, 7z, RAR, tar…), Network drive, Find files |
| [plugins.md](docs/architecture/plugins.md) | Plugin discovery and loading (main, pool, admin helper), drives, dialogs, list actions, columns, tabs, hotlist entries, content stores, decorations, colour rules, `Show-PcViewer`, `Test-PcPlugin`, API freeze |
| [shipped-plugins.md](docs/architecture/shipped-plugins.md) | Azure, S3, SFTP, Containers, Git, multi-rename, Processes, Services, cloud drives, directory compare and sync, checksums, media, Oh My Posh |
| [configuration.md](docs/architecture/configuration.md) | config.json, licensing (usage, keys, company device), session.json, dates, fonts, syntax colours, Settings and About |
| [logging.md](docs/architecture/logging.md) | The app's log: files, retention, levels, every event, what is never logged, the administrator helper's log |
| [viewer.md](docs/architecture/viewer.md) | F3 viewer: media, camera raws, highlighting, hex view, Markdown/CSV/fonts/PDF, zoom, find, viewer windows |
| [explain.md](docs/architecture/explain.md) | Explain viewer: `describe` op, describers, model run, cache, consent, ask more, several files, vision |
| [views.md](docs/architecture/views.md) | List popup, gallery and thumbnails, disk usage view, F3 on a folder, PowerShell format view, file icons |
| [go-to-file.md](docs/architecture/go-to-file.md) | Go to file (Ctrl+G): the search helper process, what is indexed, closing the index before renames, popup and preview |
| [agent.md](docs/architecture/agent.md) | Agent pane: providers, keys, GitHub Copilot, tools and cards, script library, last error, renderer, settings |

Plugin authors' documentation is [docs/plugins.md](docs/plugins.md); designs and plans are in `docs/design/`.

## Keep in step

Several things are declared in more than one place; tests catch most mismatches, but only at test time.

- A bridge op the page sends: its type in `BridgeOps` (`src/shared/protocol.ts`), its handler in `Engine.Handlers` (`Engine.cs`), and `RENDERER_OPS` in `src-tauri/src/sessions.rs`; argument checks in `guard.rs`; viewer windows only through `viewer.rs` `request_args`.
- An app command: declared in `src-tauri/build.rs` and allowed in `capabilities/main.json` (a `lib.rs` test).
- A config value: `DEFAULT_CONFIG` in `src/shared/config.ts` and `src-tauri/config-defaults.json` (`platform/tauri.test.ts`).
- A default key: the shipped `resources/keys.ps1` and `DEFAULT_KEYS` (and `DEFAULT_IN_TERMINAL`); an integration test compares them.
- A public `*-Pc*` command or UI action id: its line in `docs/plugins.md` (integration tests); plugin API changes also update `docs/plugin-sample` and their tests.
- A new or renamed `##` or `Shipped: …` heading in `docs/plugins.md`: `SECTIONS` in `scripts/skill.ts` (unit test), which decides the agent skill's reference file it goes to.
- A store module export that is not a method: `NOT_METHODS` in `store/index.ts` (unit test).
- A toolbar icon name: `TOOLBAR_ICONS` and the default keys.ps1 header (unit test).
- An archive extension: `ArchiveFormats.cs`, `src/shared/archives.ts` (`ARCHIVE_EXTENSIONS`, and `PACK_FORMATS` for the ones that can be created; an integration test) and the `-Extension` lists in `resources/keys.ps1`.
- A shipped dependency or font: `pnpm notices`, and `NOTICES` in `About.tsx`.

## Design system

Use the zemires tokens in `src/renderer/src/design-system/tokens.css`. They are copied from `D:\zemires\zemires-design-authority`, so copy updates over rather than referencing that repo.

- Warm near-black canvas, with cyan `#00b6f1` as the only accent. Cyan means "the keys go here": the focus and the cursor, never the selection.
  - Focus: what has the keyboard (panel, terminal, agent) gets a 2px cyan bar on top; a focused panel's header is tinted too. The active panel while the terminal or agent has the keyboard keeps a dimmed bar and a faint cyan outline on its cursor; the inactive panel's cursor is a hairline outline. The focused panel's (and list popup's) cursor is filled cyan with a 3px bar.
  - Selection: `config.selectionColor` (`yellow` default | `orange` | `red` | `pink` | `purple` | `green` | `blue`, `parseSelectionColor`; Settings → General → File list, Alt+O): a design-system tag colour, which `App.tsx` puts on the root as `--sel`/`--sel-soft` (`var(--tag-<name>)`, so the light theme adapts; app.css's `:root` holds yellow as the fallback). Selected rows and tiles get the soft tint and the colour on their text; a selected cursor row mixes it with the cyan.
- Fonts: Stack Sans Text for the UI; the terminal defaults to Cascadia Mono (installed with Windows 11). Installed Nerd Fonts provide prompt glyphs as a fallback.
- Caskaydia Cove (`design-system/fonts/CaskaydiaCove-*.woff2`) is for local use only: it is git-ignored and not in the repository. Where a local copy exists, `terminalFontFamily: "Caskaydia Cove"` uses it at weight 300 in dev; without it the build warns that the font URL stays unresolved, which is expected.
- The terminal's ANSI theme in `Terminal.tsx` is built from the same palette.
- App icon: `resources/icon.ico` and `icon.png` (zemires mark, cyan variant), generated by `pwsh scripts/make-icon.ps1`. The window uses it, with its own AppUserModelID (`ch.zemires.pwshcommander`, the same as the Electron build had, so existing pins and shortcuts group with it).

## Workflow (pull requests)

- Make every change on a feature branch, never directly on `main`.
- Open a pull request to `main`. Merge it with **squash merge** by default.
- The PR is verified by the CI build: `.github/workflows/ci.yml` runs on every PR to `main`: job `test` (typecheck, lint, unit, plugin and integration tests), job `package` (Rust tests, clippy, the notices check, `tauri build` and the package and name checks) and job `pwsh-lint` (PSScriptAnalyzer) side by side, and `build`, the required check, which passes only when all three did. Merge only once it is green.
- A PR needs the approval of a zemires Core member (`.github/CODEOWNERS`, the `core-approval` ruleset on `main`). Core members may merge PRs without one (the team is exempt from that ruleset); the `main-PR` ruleset (PR, squash, green `build`) has no bypass.
- Delete the feature branch after a successful merge (remote and local).
- Releases (tags, see Commands and [build-and-release.md](docs/architecture/build-and-release.md)) are cut from `main` after the PR is merged.

## Conventions

- Licensing: source-available under PolyForm Noncommercial 1.0.0 (`LICENSE`, with the `Required Notice` line) plus a commercial licence (`COMMERCIAL.md`: prices, who needs one). Keep README's License section, `COMMERCIAL.md`, the About dialog's copyright line and `package.json` `license` in step; the installer's licence page is generated from COMMERCIAL.md and LICENSE. External contributions need the CLA (`CONTRIBUTING.md`).
- Every source file starts with the licence and copyright header (SPDX line, then zemires GmbH): run `pnpm headers` after adding a file (`scripts/headers.ts`; `tests/headers.test.ts` checks it). Not in `docs/` (sample plugins) and `skills/`, which are MIT-0, generated files, or the user's keys.ps1 template.
- Design specs go in `docs/design/specs/` and implementation plans in `docs/design/plans/` (`YYYY-MM-DD-<topic>.md`), never `docs/superpowers/`; this overrides the default locations of the brainstorming and writing-plans skills.
- Pin exact dependency versions (no `^` / `~`).
- `node-pty` (integration tests, and its bundled ConPTY files) ships N-API prebuilds, so no compiler is needed.
- The bridge compiles against `System.Management.Automation` and `System.Drawing.Common` with `ExcludeAssets=runtime`, because the hosting pwsh provides both. It targets `net8.0-windows` with `UseWPF` for WIC decoding (pwsh on Windows ships WPF); WPF projects drop `System.IO` from the implicit usings, so the csproj adds it back.
- Quote PowerShell literals with `q()` (TS) or `Engine.Quote` (C#). Both also double typographic single quotes, which PowerShell treats as quotes.
