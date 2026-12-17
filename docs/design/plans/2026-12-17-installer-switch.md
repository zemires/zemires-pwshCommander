# Switching users from the Electron installer to the Tauri build

Follows `docs/design/specs/2026-12-16-tauri-prototype-report.md` ("What is left": moving Electron users over, CI, removing Electron). Starts from `main` after #131 (argument checks, notices, the installer's PowerShell check in `src-tauri/nsis/hooks.nsh`).

Goals:

1. **Nothing says "Tauri"** to a user: product name, exe, installer file, install folder, uninstall entry, Start menu, Task Manager, update feed URL, About dialog.
2. **Same install folder as Electron**: `%LOCALAPPDATA%\Programs\pwshCommander` by default, or the folder the user picked in Electron's installer.
3. Existing Electron installs move over **through their own updater**, with no extra Electron release, and keep config, keys, sessions, agent keys, shortcuts and taskbar pins.

## Facts this rests on

Checked on this machine (Electron 0.9.1 installed) and in Tauri CLI 2.13.1's `installer.nsi`:

| | Electron (electron-builder) | Tauri NSIS, as configured now |
|---|---|---|
| Install folder | `%LOCALAPPDATA%\Programs\pwshCommander` (changeable) | `%LOCALAPPDATA%\pwshCommander (Tauri)` (`$LOCALAPPDATA\${PRODUCTNAME}`) |
| Exe | `pwshCommander.exe` | `pwshCommander-tauri.exe` |
| Uninstall key (HKCU) | `…\Uninstall\34ae2e20-d05f-5c0f-bdce-69bb453b2ff2` (UUID v5 of the appId) | `…\Uninstall\<productName>` |
| Install location kept in | `HKCU\Software\34ae2e20-…\InstallLocation` | `Software\<publisher>\<productName>` and the uninstall key's `UninstallString` |
| Uninstaller | `Uninstall pwshCommander.exe`, `QuietUninstallString` = `… /currentuser /S` | `uninstall.exe` |
| AppUserModelID | `ch.zemires.pwshcommander` (set in main; on shortcuts) | the identifier on shortcuts (`io.zemires.pwshcommander.tauri`); the process sets none |
| Update feed | `win-x64/latest.yml`, Authenticode publisher check | `win-x64-tauri/latest.json`, minisign check |

- **Tauri's default folder would collide with our data**: with `productName` = `pwshCommander`, Tauri's per-user default becomes `%LOCALAPPDATA%\pwshCommander`, which already holds the app's own data (`network.json`). So the default must change anyway.
- **What the Electron app runs on update**: `autoUpdater.quitAndInstall(true, true)` (`src/main/updater.ts`) starts the downloaded installer with `--updated /S --force-run`, after checking its sha512 from `latest.yml` and its Authenticode publisher (`zemires GmbH`, the same Artifact Signing profile the Tauri release already uses). Quitting with a downloaded update runs it with `--updated /S` (`autoInstallOnAppQuit`).
- **Tauri's installer**: in `Section Install`, `SetOutPath $INSTDIR` comes right before `NSIS_HOOK_PREINSTALL`, so the hook can still change `$INSTDIR`; it starts the app after a silent install only with `/R`, so it ignores `--force-run`; a silent run skips every page, `.onInit` included only from the template.
- Both builds share `%APPDATA%\pwshCommander` (config.json, keys.ps1, session.json, secrets.json, and Electron's `Local State`, whose DPAPI key the Rust secret store reads). Electron's uninstaller leaves it (`deleteAppDataOnUninstall` is off); it must stay that way.

## Decision: no "last Electron release"

The report planned one last Electron release whose feed points at the new installer. That is not needed: **the Tauri release writes Electron's `latest.yml` itself**, next to its own `latest.json`, in the same folder `win-x64/`. Every Electron install, whatever its version and whenever it next checks, finds the new version, downloads the (Tauri) installer, checks hash and publisher, and runs it silently. The installer removes the Electron build and installs into its folder.

Electron clients then never see an Electron-built release again. The Tauri app reads `latest.json`; Electron apps read `latest.yml`; both name the same installer. Keep writing `latest.yml` with every release for at least six months (it costs one small file), so installs that were off for a while still come over.

Rollback while the switch is young: Electron clients that have not updated yet are protected by restoring the previous `latest.yml`. Clients that already switched get fixes through `latest.json`. The one-shot risk is only the installer hop itself, which the rehearsal below covers.

## Work, in pull requests

### PR 1 — no "Tauri" anywhere a user looks

`src-tauri/tauri.conf.json`:
- `productName`: `pwshCommander`; `mainBinaryName`: `pwshCommander` (same exe name as Electron, so shortcuts and pins keep their target).
- `identifier`: `ch.zemires.pwshcommander` (Electron's AppUserModelID; also names the WebView2 data folder `%LOCALAPPDATA%\ch.zemires.pwshcommander`, which is not our data folder). The prototype's `io.zemires.pwshcommander.tauri` folder is left on the few test machines; remove it by hand.
- `bundle.publisher`: `zemires GmbH`, `bundle.copyright`: as electron-builder.yml, `bundle.shortDescription` / `longDescription`: `pwshCommander` (they land in the exe's version info).
- `plugins.updater.endpoints`: `…/pwshCommander-releases/win-x64/latest.json`.

Rust: at start, `SetCurrentProcessExplicitAppUserModelID("ch.zemires.pwshcommander")` (Electron's `app.setAppUserModelId`), so the window groups with the shortcuts and existing taskbar pins instead of showing a second icon.

Renderer: the About dialog stays as it is: its runtime line shows `Tauri <version> · WebView2 <version>`, and its licence list keeps the `Tauri` and `@tauri-apps/api` rows, as does the notices file (their MIT/Apache licences require the credit). The About dialog is the one place that names it.

CI file names: rename the installer to `pwshCommander-Setup-<version>.exe` (Tauri writes `pwshCommander_<version>_x64-setup.exe`; rename before the updater `.sig` is checked and the feed written, and keep the `.sig` matching), and the feed script's output accordingly. Internal names (`src-tauri/`, `tauri:build`, `TAURI_SIGNING_PRIVATE_KEY`, `THIRD_PARTY_NOTICES.tauri.txt` in the repo) stay; they never reach a user.

The feed moves to `win-x64/` now, next to Electron's files: the upload never replaces an installer that is already there (Electron's installers share the name pattern, and `latest.yml` holds their hash).

A check that keeps it so (`scripts/check-names.ps1`, run by the release workflow on the built installer, `-Install` on the runner; a Rust test covers the names in tauri.conf.json): no `tauri` (case-insensitive) in the installer's file name, the exe's name and version info (FileDescription, ProductName, CompanyName, OriginalFilename), the NSIS caption and branding text, and, after a test install on the runner, the uninstall entry (DisplayName, Publisher), the Start menu and desktop shortcut names, and the install folder.

### PR 2 — installer: same folder, Electron removed, app restarted

All in `src-tauri/nsis/hooks.nsh` (no copy of Tauri's template, so Tauri CLI updates stay cheap):

1. **Default folder** (`pcInstallDir`, used twice): if Tauri's own previous install exists (its uninstall key) or `/D=` was given, change nothing. Else, if the Electron install is there (`HKCU\Software\34ae2e20-d05f-5c0f-bdce-69bb453b2ff2\InstallLocation`, else the folder of that uninstall key's `QuietUninstallString`), use its folder. Else `$LOCALAPPDATA\Programs\pwshCommander`.
   - Interactive runs: call it from the create function of the custom page the hooks file already declares before Tauri's pages (the PowerShell page; it runs, then aborts itself when pwsh is fine), so the directory page shows the right folder.
   - Silent and passive runs (electron-updater, winget, `/P`): call it at the top of `NSIS_HOOK_PREINSTALL`, then `SetOutPath $INSTDIR` again.
2. **Remove the Electron build** (`NSIS_HOOK_PREINSTALL`, after the folder is known, before Tauri copies files): when the Electron uninstall key exists, run its uninstaller with `ExecWait '"<dir>\Uninstall pwshCommander.exe" /currentuser /S --updated _?=<dir>'`. `--updated` keeps shortcuts, taskbar pins and app data (electron-builder treats it as an update); `_?=` makes NSIS wait for it. Then delete the uninstaller exe left behind by `_?=`, and the Electron files the uninstaller may leave (`resources\`, `locales\`, `*.pak`, `*.dll` of Electron's, `LICENSE*`) only by these known names, never `RMDir /r` of the folder. If the uninstaller fails, stop with a message in interactive mode, and in silent mode go on installing (the new exe overwrites the old one; the stale Electron entry is removed by hand: `DeleteRegKey HKCU` of both keys).
   - Running app: the Electron app has quit before its updater starts the installer, but its pwsh sessions may still hold `resources\bridge\*.dll`. Tauri's `CheckIfAppIsRunning` only looks for `pwshCommander.exe`; the hooks wait until the old exe, the old bridge dll and the new one can be opened for writing (up to 15 s, then go on when silent or passive, ask to retry or cancel when interactive).

Done in `src-tauri/nsis/hooks.nsh`. Rehearsed in Windows Sandbox with the v0.9.1 Electron installer (2026-12-17): the update from the app (`--updated /S --force-run`), the update on quit with the desktop shortcut deleted, Electron in a custom folder, a fresh `/S` install and a Tauri-to-Tauri update after deleting the desktop shortcut all passed every installer check (folder, Electron files and keys gone, Apps entry, shortcuts, the data folder untouched, the app started only with `--force-run`); with PowerShell 7 and the Electron app running a session, the switch took 9 s and kept `keys.ps1`. The sandbox cannot run the new app (it reports a WebView2 version but has no working runtime, and the bootstrapper fails there with 0x80040902), so the app after the switch is checked in the rehearsal on a real machine.
3. **Restart after electron-updater**: in `NSIS_HOOK_POSTINSTALL`, when the command line holds `--force-run`, start the app with `nsis_tauri_utils::RunAsUser "$INSTDIR\pwshCommander.exe" ""` (Tauri's own `/R` path does the same).
4. **Desktop shortcut**: Tauri's installer creates it on every silent or passive run, so a shortcut the user deleted would come back with each update. `NSIS_HOOK_PREINSTALL` notes whether `$DESKTOP\pwshCommander.lnk` exists and whether this is a first install (neither Tauri's nor Electron's uninstall key); `NSIS_HOOK_POSTINSTALL` deletes the shortcut again when it did not exist before an update. A first install, interactive or silent, still creates it (as Electron did).
5. **Leftovers**: on first start the Rust app removes `%LOCALAPPDATA%\zemires-pwshcommander-updater` (electron-updater's cache, which held the installer that is running during the install, so the installer cannot delete it).

The update path between Tauri versions is unchanged: Tauri's own uninstall key then exists, so step 1 keeps the folder and step 2 finds no Electron.

### PR 3 — release pipeline and CI

- `release.yml` (tag `v<semver>`) builds the Tauri app instead of Electron: the steps of `release-tauri.yml` (bridge, `cargo test`, notices check, `tauri build` with the version overlay and `signCommand`, signature checks of installer and the exe inside it). `release-tauri.yml` is removed.
- Feed (`publish-feed`, environment `release`), all under `pwshCommander-releases/win-x64/`: the installer first (never replaced: an identical one is skipped, a different one fails the job; the minisign signature is inside `latest.json`, so no `.sig` is uploaded), then `latest.json` (Tauri), then **`latest.yml` for Electron clients** last, both no-cache. A manual run with the `staging` input publishes the same to `win-x64-staging/` (no release, no winget), for the rehearsal with the signed build. `scripts/tauri-feed.ts` writes both: `latest.yml` as electron-builder does (`version`, `files: [{url, sha512, size}]`, `path`, `sha512`, `releaseDate`; sha512 in base64), with no blockmap, so electron-updater downloads the whole 3 MB file instead of trying a differential download. The checks afterwards: both URLs (storage and `public.zemires.io`) announce the version, and the `latest.yml` hash matches the uploaded installer.
- GitHub release: the installer, plus a zip of the app folder (exe and resources) in place of `win-unpacked`.
- `winget` job: unchanged command, but the first Tauri version needs a **hand-made winget-pkgs PR**, because the manifest's `ProductCode` / `AppsAndFeaturesEntries` change from `34ae2e20-d05f-5c0f-bdce-69bb453b2ff2` to `pwshCommander` and wingetcreate cannot read them from an NSIS installer. The job leaves a notice instead of running while winget-pkgs has no zemires.pwshCommander yet (on 2026-12-17 the first submission, 0.9.0, is still open: microsoft/winget-pkgs#507100) or its newest manifest still names the Electron ProductCode; submit that version by hand, later versions go through `wingetcreate update` again.
- `ci.yml`: add `cargo test`, `cargo clippy -- -D warnings`, the Tauri notices check, `tauri build` (unsigned), `check-package.ps1 -App src-tauri/target/release -Plugins plugins` and `check-names.ps1 -Install`. CI no longer builds the Electron app (decided 2026-12-17). The four older clippy findings (pty.rs transmutes, viewer.rs nested `if`) are fixed in this PR.

### Rehearsal (before tagging)

Locally, with a loopback feed (the packaged app honours `PWSHCMD_UPDATE_URL` only on loopback), with unsigned builds first, then with the signed CI artifact of a manual `release.yml` run (that exercises electron-updater's publisher check):

| Case | Expect |
|---|---|
| Electron 0.9.1 in the default folder, update from the dialog | app restarts as the new build in `%LOCALAPPDATA%\Programs\pwshCommander`; one Apps entry "pwshCommander <new>", publisher zemires GmbH; no Electron files left |
| Electron in a custom folder (`D:\Tools\pwshCommander`) | same, in that folder |
| Downloaded update installed on quit (no `--force-run`) | installed, not started |
| pwsh sessions still running from the old app | installer waits, then installs |
| Taskbar pin and desktop shortcut from Electron | pin still starts the app and groups with its window; shortcut works |
| Desktop shortcut deleted by the user before | stays deleted, on the switch and on later Tauri updates |
| config.json, keys.ps1, session.json, plugins, agent key | all as before; agent connection test passes |
| Interactive run of the new installer over Electron | directory page shows the Electron folder; Electron removed |
| `winget upgrade zemires.pwshCommander` over Electron (local manifest, `winget install --manifest`) | as the silent case |
| Fresh machine, no Electron | `%LOCALAPPDATA%\Programs\pwshCommander`; nothing written to `%LOCALAPPDATA%\pwshCommander` but app data |
| Next Tauri update after the switch | same folder, via `latest.json` |
| Uninstall the new build | folder and entry gone; `%APPDATA%\pwshCommander` kept |

Then once against the real feed with a staging prefix (`win-x64-staging/`, uploaded by a manual run), pulled through a loopback proxy by a signed Electron 0.9.1 install.

### Release

Tag `v0.10.0` on `main`: the switch is the whole of that minor version. Watch the feed checks, update one real Electron install, submit the winget manifest by hand.

### Afterwards (own PR, after the release has settled)

Remove Electron as the report lists (`src/main` except `session.ts` and the agent's TypeScript, the preload, electron-builder, `electron-builder.yml`, `resources/installer.nsh`, `pnpm dist`), and rewrite CLAUDE.md and README for the Tauri build (commands, the Rust layer, release, update feed with both files).

## Decisions (2026-12-17)

1. **About dialog**: unchanged, the Tauri version in the runtime line and the Tauri rows in the licence list included.
2. **Desktop shortcut**: an update never brings back a shortcut the user deleted (PR 2, step 4).
3. **Version**: the switch ships as `v0.10.0`.
