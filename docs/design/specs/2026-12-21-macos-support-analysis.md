# macOS support: options, architecture, risk and impact

Status: analysis, nothing decided. First written 2026-12-21 at `e77e2cd`, redone 2026-12-27 at `4ae9791`, updated the same day with the [spike's result](../plans/2026-12-27-macos-spike.md#result).

How sure each statement is: **measured** (built or counted here), **source** (read in the source of .NET 8.0.0 or PSReadLine 2.3.6), **spike** (ran on macOS 26, arm64 and Intel), otherwise judgement.

## 1. Verdict

macOS support is **feasible, as a port in the same codebase**. The bridge is in better shape than the first analysis assumed, the key wake works on a Mac, and the app and the features around media carry most of the work.

- **The bridge's core already compiles without Windows** (measured). Built for plain `net8.0` without WPF, 6 of its 73 C# files had to be left out, with 2 small stubs in their place: 0 errors. With six Windows-only calls patched it also runs in pwsh on macOS (spike).
- **The wake works** (spike), as the single byte `FF` written into the terminal. See §4.
- **The Rust app has no platform separation** (measured): no `cfg(windows)` anywhere, and 19 of its 31 source files use a Windows API or a Windows folder variable.
- **The gap grows with each release.** See §2.

Rough size for one developer who knows the code: 1–2 weeks for a go/no-go spike, 2–3 months to a usable version, 4–6 months to near parity.

## 2. What changed since the first analysis (56 commits)

| Change | Effect on macOS |
|---|---|
| Go to file (`src-tauri/src/search`) | Mostly good. The engine, `fff-search`, names macOS as supported, and the helper process is portable. `place.rs` (drive types, cloud roots) and `host.rs` (process flags) need macOS versions. Closing the index before a rename exists because Windows refuses the rename; macOS probably does not need it |
| Media plugin: conversion, resizing, metadata, contact sheets | **The largest new cost.** `ImageConvert.cs` and `ImageMetadata.cs` use WPF imaging. Video and audio go through ffmpeg and carry over, but the plugin looks for `ffmpeg.exe` and offers winget |
| 7z, RAR, tar (SharpCompress) | Good: managed code. The origin mark of downloaded files is a trap, see §3.2 |
| Repository commands (`Repositories.cs`) | Needs work: `\` in path logic, `.\gradlew.bat`, `Scripts\Activate.ps1`, editors found as `.exe` in Program Files |
| Oh My Posh plugin | Small: program and font lookup and the winget line |
| Azure saved connections | `CredentialVault.cs` calls Windows Credential Manager. It is behind `ICredentialVault`, so a Keychain version fits in |
| App log, WebView2 check, colour mode, title bar fixes | More Windows code in the app: `applog.rs` (OS version, folder), `webview2.rs` (not needed on macOS), `shell.rs` |
| CI split into parallel jobs | Good: a macOS job can be added beside them |

Windows-only code in the bridge went from 4 to 6 WPF files, now about 2,600 of 25,900 lines (10 %). Files with P/Invoke stay at 14.

## 3. Inventory

### 3.1 App (`src-tauri`, 11,000 lines)

| Area | macOS equivalent | Difficulty |
|---|---|---|
| `pty.rs` (ConPTY) | `openpty` and a child process, e.g. the `portable-pty` crate | Low |
| `pipe.rs`, `session.rs` (named pipe) | Unix domain socket. .NET's `NamedPipeClientStream` already uses one, and takes an absolute path as the name (source), so the bridge's client stays. Put the socket in a folder only the user can open; its path may have about 100 characters | Low |
| `session.rs`, `sessions.rs` (`pwsh.exe`, `USERPROFILE`) | Find `pwsh` in the package and Homebrew folders, use `HOME`. Apps started from Finder do not get the shell's `PATH` | Low–Med |
| Folders (`APPDATA`, `LOCALAPPDATA`) in about 8 files | One shared function: Application Support, Caches, Logs | Low |
| `agent/secrets.rs` (DPAPI) | Keychain | Low |
| `agent/copilot/runtime.rs` | macOS downloads in `copilot-runtime.json`, and a code signature check in place of Authenticode | Med |
| `device.rs` (Entra or domain join) | Device management enrolment, or nothing. A policy question | Low |
| `drop_target.rs` (655 lines, OLE over WebView2) | A new implementation. The page side (`nativeDrops.ts`) listens to `window.chrome.webview`, which WKWebView lacks | High |
| `shell.rs`, `TitleBar.tsx` | Native window buttons and menu bar | Med |
| `permissions.rs`, `Settings.tsx` (`queryLocalFonts`) | WKWebView has no such API: a native font list | Low–Med |
| `media.rs`, `platform/media.ts`, CSP | Another address form for `pcmedia` on macOS, also in the CSP. Test video seeking and the PDF viewer, which is WebView2's own | Med |
| `search/place.rs`, `search/host.rs` | Volume type and cloud folders by path | Low |
| `updater.rs`, `tauri.conf.json` | A second feed and bundle type. The feed address, the bundled ConPTY and the NSIS target are fixed to Windows today | Med |

### 3.2 Bridge (25,900 lines)

**Left out in the trial build:** `Clipboard.cs`, `Exif.cs`, `ImageConvert.cs`, `ImageMetadata.cs`, `Media.cs`, `RawDecoder.cs`. Some of it is portable logic beside the WPF calls (image geometry, EXIF parsing, media duration) and can be separated.

**Compiles, but fails or misbehaves when called:** the compiler marks Windows-only calls in 12 more files, most in `Thumbs.cs`, `Describe.cs`, `CloudFiles.cs`, `Hotlist.cs` and `Drops.cs`. It does not mark direct P/Invoke, such as in `Services.cs`.

| Function | macOS |
|---|---|
| Image decoding, conversion, metadata, raws | ImageIO through a small native library, or ffmpeg for part of it. **The largest single item** |
| Thumbnails, icons | Quick Look and NSWorkspace, best called from Rust |
| Explorer menu, Properties | No equivalent: Open With, Reveal in Finder, Quick Look |
| File clipboard | NSPasteboard, from Rust. macOS has no "cut" for files; it moves on paste |
| Delete to the Recycle Bin | **Fails today**: the VisualBasic call throws off Windows (source). Used in `helpers.ps1`, `init.ps1`, `FolderSync.cs` and `MediaReplace.cs`. Needs one shared "move to Trash" function, before any release: F8 uses it by default |
| Run as administrator | `Admin.cs` checks the other end's process id with Win32 calls. macOS needs another way to elevate and to check. Security-sensitive, its own design |
| Network drive, cloud files, services | `/Volumes` and SMB mounts; the others can wait |

**A trap: the Mark of the Web.** `ArchivePath.WriteMotw` and `Lister.cs` write to `<file>:Zone.Identifier`. On Windows that is a hidden stream. On macOS it is an ordinary file name, so unpacking a marked archive or viewing a cloud file would leave stray files. It must be skipped, or use the `com.apple.quarantine` attribute.

### 3.3 Plugins

- **Azure and S3** target `net8.0-windows` only because the bridge does. Azure also needs the Keychain vault.
- **Expected to carry over with small fixes:** Checksums, Containers, Git, MultiRename, DirSync, DiskUsage.
- **Need work:** Media, Repository, OhMyPosh, Processes.
- **Windows only at first:** Services, CloudDrives, ShellExtensions.

A plugin needs a way to state its platforms in `plugin.psd1`, checked by the loader and `Test-PcPlugin`.

### 3.4 Page

- **Paths:** `entries.ts`, `scope.ts`, `ps.ts`, `driveJump.ts`, `drives.ts`, `hotlist.ts`, `usage.ts` and `store/operations.ts` assume `\`, drive letters or shares. On macOS `\` is a legal character in a file name, so replacing `/` by `\` is wrong there, not just unusual.
- **Keys:** `chord` in `keys.ts` drops the Cmd key, so Cmd+C would arrive as plain "C". The chord grammar in `dsl.ps1` knows Ctrl, Alt and Shift only. F-keys need Fn by default, Ctrl+Up/Down/Left/Right belong to Mission Control, and Option types characters, which collides with Alt+letter quick search.
- **Drives:** one root, `/`, plus volumes. The drive menu, Alt+F1/F2 and typed drive names need a new meaning. Registry and Cert do not exist.

### 3.5 Build and release

- A macOS CI job, and integration tests over a socket. Many tests contain Windows paths.
- Apple Developer ID, hardened runtime, notarization, `.dmg`, and a second update feed.
- PowerShell 7 required (guided install) or bundled.

## 4. The wake

Today `Native.cs` writes a key press into the Windows console's input. macOS has no such buffer: PSReadLine reads terminal bytes through .NET.

**Proposal:** the bridge asks the app over the socket, and the app writes a reserved key, the byte `FF`, into the terminal it owns. The queue in `Engine.cs` and `__PwshCmd_OnWake` stay as they are.

What .NET's `KeyParser` and PSReadLine say (source):

- Ctrl+Alt+Shift+F24 cannot be sent: the parser knows function keys up to F20.
- `ESC[34;8~` gives Ctrl+Alt+Shift+F20, the first candidate. It works at a quiet prompt but is lost, and spoils the cursor position, when it arrives during a cursor query (spike): .NET takes it for the answer. Any escape sequence has this problem.
- The byte `FF` is no UTF-8, so .NET reads **U+FFFD**, which no keyboard types and PSReadLine can bind. .NET keeps it when it arrives during a cursor query (spike).
- PSReadLine's idle event is no way out: it comes after 300 ms and only while the input line is empty, so a half-typed command would block every panel action.

What the spike found on the two open points:

1. **Cursor position queries.** On Unix, .NET asks the terminal where the cursor is and waits for the answer on the input (source). That answer comes from xterm.js in the page, so prompt redraws now depend on the page, also in hidden tabs, before the page has loaded, and in tests without a terminal. ConPTY answers this itself today. **Rust has to answer** (spike): each command costs two queries, and without an answer the first prompt takes 13 s.
2. **The Enter race.** A wake sent just as a command starts reaches that command's input as stray characters. The bridge only asks while PSReadLine reads, which keeps the window small, not zero. The spike never hit it in 20 rounds, and the session recovers if it happens.

## 5. Architecture

| Option | Assessment |
|---|---|
| **A. One codebase with platform modules** | **Recommended.** Every feature is shared, Windows code moves but does not change |
| B. A separate macOS app or fork | Falls behind at once: 56 commits in six days |
| C. The page on macOS, pwsh on a remote Windows machine | Another product: no local Mac files |

For option A:

1. **Rust:** a `platform` module with Windows and macOS versions of terminal, socket, folders, secrets, shell integration, drops and wake. The Windows crates become dependencies of the Windows target only.
2. **Bridge:** `PwshCommander.Bridge` for `net8.0`, and `PwshCommander.Bridge.Windows` with the WPF, COM and Win32 parts, loaded only on Windows. Interfaces for images, Trash, clipboard, thumbnails and origin mark. Plugins then build against the portable assembly.
3. **Native macOS calls live in the app where possible.** The bridge asks for them as it already asks for the file index (`indexAsk`). This avoids a second native library inside pwsh, except perhaps for images.
4. **Page:** the app tells it the platform. Path functions follow it, and default keys come in two sets.
5. **Protocol:** a `wake` event, and requests for Trash, clipboard and thumbnails.

**Worth doing now, even without a decision:** a CI step that builds the bridge for `net8.0`, once it is split. It stops new Windows dependencies from entering the core unnoticed.

## 6. Plan

| Phase | Content | Done when | Size |
|---|---|---|---|
| 0. Spike (**done**, passed) | Terminal, socket, portable bridge and wake on a Mac | A panel `cd` and a typed command work at the prompt, a half-typed line survives, redraw time is measured | 1–2 weeks |
| 1. Seams | Bridge split, `platform` module, cursor answers in Rust, path functions, CI on both | Windows tests unchanged and green; the app starts on macOS | 3–4 weeks |
| 2. Usable | Panels, terminal, copy/move/Trash, viewer for text and common images, Go to file, archives, Mac keys, Keychain, signed `.dmg` | Daily use on Apple Silicon | 5–7 weeks |
| 3. Parity | Thumbnails, clipboard, drag and drop, image conversion, administrator, plugins, updater | Release quality | 8–12 weeks |

Signing moved into phase 2: macOS privacy permissions are tied to the app's signature, so testing them unsigned misleads.

## 7. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Prompt stuck on cursor queries | High unless answered in Rust | High | Answer from Rust (phase 1) |
| A later .NET or PSReadLine reads the wake byte differently | Low | High | A macOS CI test of the wake |
| Privacy prompts for Desktop, Documents, Downloads, volumes | High | High | Usage texts, guidance to Full Disk Access |
| Windows regressions from the split | Medium | High | Move code without changing it; existing tests gate each step |
| macOS falls behind as features are added | High | High | macOS in CI from phase 1; decide per feature whether it is Windows only |
| Tools not found because of `PATH` | High | Medium | Start through a login shell; check that the process id the app compares stays the same |
| Keys nobody likes | High | Medium | A Mac set by default, the Total Commander set as an option |
| Image work larger than planned | Medium | Medium | Ship without conversion first |
| Stray `:Zone.Identifier` files, wrong `\` handling | High if missed | Medium | Tests with such names in phase 1 |
| Differences between WKWebView and WebView2 | Medium | Medium | Check video, PDF, fonts, terminal drawing in phase 2 |

## 8. Impact

- **Windows users:** none intended.
- **Code:** the bridge splits in two, most Rust files are touched at least for folders, and the path functions are rewritten.
- **Each new feature:** a decision and a test for a second platform. This is the lasting cost, larger than the port itself over time.
- **Costs:** Apple developer membership, macOS CI time, a Mac for testing.
- **Documents:** README, `COMMERCIAL.md` (company device check), `docs/plugins.md` and most architecture pages describe Windows only.

## 9. Decisions needed

1. Is there enough demand to accept the lasting cost of a second platform?
2. Apple Silicon only, or Intel too?
3. PowerShell installed by the user, or bundled?
4. Mac keys or Total Commander keys by default?
5. Which features may be missing in the first version? Proposal: image conversion, administrator, services, cloud files, Explorer menu.
6. What does the company device check do on macOS?
