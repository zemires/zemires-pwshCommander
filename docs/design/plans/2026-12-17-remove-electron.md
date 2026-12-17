# Remove Electron from the project

Date: 2026-12-17. Follows `2026-12-17-installer-switch.md`: v0.10.0 shipped the Tauri build to every user, and installed Electron builds update to it through `win-x64/latest.yml`.

## What stays because users still need it

- `scripts/tauri-feed.ts` keeps writing `latest.yml` for Electron installs that have not updated yet (at least six months, until 2027-06).
- `src-tauri/nsis/hooks.nsh` keeps replacing an Electron install (`PC_ELECTRON_GUID`, the Electron file list); `src/main/installerHooks.test.ts` keeps the GUID equal to the UUID of the old appId, which therefore moves out of `electron-builder.yml` into the test.
- The Rust app keeps removing electron-updater's cache folder and setting the old AppUserModelID.

## Footprint

| Part | Files | Fate |
|---|---|---|
| Electron shell | `src/main/index.ts`, `src/preload/`, `src/main/updater.ts`, `src/main/media.ts`, `electron.vite.config.ts`, `electron-builder.yml`, `resources/installer.nsh` | delete |
| Main-process services that Rust ported | `configFiles.ts`, `dropFiles.ts`, `agent/secrets.ts`, `agent/scripts.ts`, `agent/prompt.ts` (+ tests) | delete (Rust has them with its own tests: `files.rs`, `drop.rs`, `agent/*.rs`) |
| `ipcGuard.ts` | Electron's argument checks; `configPatch` is used by `platform/tauri.ts` | keep `configPatch` (and what it needs) as `src/shared/configPatch.ts` with its tests; delete the rest (Rust: `guard.rs`) |
| Agent core | `agent/service.ts`, `loop.ts`, `providers/`, `sse.ts`, `systemPrompt.ts`, `testServer.ts` (+ tests) | keep: the page runs them (`platform/agent.ts`); move to `src/renderer/src/agent/` (step 2) |
| pwsh session | `session.ts` (node-pty), `session.int.test.ts`, `fixtures/` | keep as the integration-test harness of the bridge (node-pty becomes a devDependency); move to `tests/` (step 2) |
| Other tests in `src/main` | `installerHooks`, `tauriFeed`, `toolbarIcons`, `notices` | keep; move to `tests/` (step 2) |
| Packages | `electron`, `electron-builder`, `electron-vite`, `electron-updater`; `postinstall` | remove; `node-pty` → devDependency |
| Scripts | `dev`, `build`, `dist`, `dist:dir`, `start` (Electron) | `dev` = `tauri dev`, `build` = `tauri build` (both after `pnpm bridge`); drop `tauri:*`, `dist*`, `start` |
| Notices | `resources/THIRD_PARTY_NOTICES.txt` (Electron), `.tauri.txt` | one file, `resources/THIRD_PARTY_NOTICES.txt` (today's Tauri content); `notices.ts` loses the Electron mode, `--tauri` becomes the default; its unit test needs cargo, so stays in CI as `--check` |
| Renderer | `main.tsx` platform switch, `About.tsx` (`NOTICES` for Electron, `AppInfo.tauri`), comments "Tauri prototype" | Tauri only; About keeps naming Tauri (decision of the installer switch) |
| Shared | `src/shared/update.ts`, `ipc.ts` (`PcApi`), `media.ts`, `viewer.ts` | keep (the page uses them); drop Electron-only members and comments |
| Docs | `CLAUDE.md` (Electron architecture, commands, updater, IPC guard), README, `check-package.ps1` default | rewrite for the Tauri build |

## Steps (one PR each)

1. **Shell and packages.** Delete the Electron shell, the ported main-process services and Electron's tests; extract `configPatch`; remove the packages and `postinstall`; new `dev`/`build` scripts; `tsconfig.node.json` includes; notices down to one file. CI and the release stay green (they already build only Tauri).
2. **Layout.** Move the agent core into the renderer, the session harness and remaining tests into `tests/`; rename `platform/tauri.ts` comments from "prototype"; `@shared` alias unchanged.
3. **Docs.** CLAUDE.md and README describe the Tauri build only; the design docs of the Electron era stay as history.

Status (2026-12-17): step 1 merged (#135), step 2 in #138 (#137 was closed by GitHub when step 1's branch was deleted). Step 3 also removed code that only the Electron build used: the `IPC` channel table in `src/shared/ipc.ts` and `resolveFeedUrl` in `src/shared/update.ts` (Rust's `resolve_feed` replaces it).

## Not removed

- Electron-era design docs and plans (history).
- `latest.yml` in the feed and the installer's Electron handling (above).
