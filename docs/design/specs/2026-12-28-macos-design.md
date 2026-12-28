# pwshCommander on macOS: design

Status: decided 2026-12-28, not started. Background: the [analysis](2026-12-21-macos-support-analysis.md) (options, inventory, risks) and the [spike](../plans/2026-12-27-macos-spike.md) (the bridge drives pwsh on a Mac). Order of work: the [plan](../plans/2026-12-28-macos.md).

## 1. Decisions

| Question | Decision |
|---|---|
| Support macOS? | Yes, in this codebase |
| Processors | Apple silicon only. macOS 27 no longer runs on Intel |
| PowerShell | Installed by the user, 7.4 or later. The app finds it and explains how to get it |
| Keys | A Mac set of its own, close to Nimble Commander's (§4) |
| Left out | Run as administrator, Windows services, the company device check |
| Later | Cloud files (states, download, free up space) |
| Image conversion | Included, without the Windows routines: `sips` and ffmpeg (§6) |
| Explorer menu | A native macOS menu in its place (§5) |

Proposed with this design: macOS 14 is the oldest version supported.

## 2. Architecture

One codebase. Windows code moves behind interfaces and does not change in behaviour.

**Bridge**
- `PwshCommander.Bridge` targets `net8.0` and holds everything portable, **all cmdlets and every type plugins name**, so the plugin API stays as it is.
- `PwshCommander.Bridge.Windows` targets `net8.0-windows` with WPF and holds the WPF, COM and Win32 implementations. `init.ps1`, `pool.ps1` and the job and admin starts load it on Windows only.
- Small macOS implementations live in the portable assembly. Moving to the Trash calls `NSFileManager` through the Objective-C runtime (P/Invoke, no native library), so it also works in background jobs, which have no app to ask.

**App**
- A `platform` module with a Windows and a macOS side: terminal, transport, folders, secrets, shell integration, drops. The `windows` crates become dependencies of the Windows target only.
- Folders: settings in `~/Library/Application Support/pwshCommander`, caches in `~/Library/Caches/pwshCommander`, logs in `~/Library/Logs/pwshCommander`.

**Page**
- The app tells it the platform once, before the store starts. Path functions, texts and default keys follow it.

## 3. Session

- **Start:** `pwsh` is looked up in the setting, then `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/local/microsoft/powershell/7`, `~/.dotnet/tools`. It starts with `-Login`, since an app started from Finder has no shell `PATH`; the process id stays the same (spike). The app sets a UTF-8 `LANG` when there is none.
- **Transport:** a Unix socket in a folder only the user can open. The `hello` check by process id stays.
- **Wake:** the bridge sends `{t:'wake'}` and the app writes the byte `FF` into the terminal while the session is at the prompt. `init.ps1` binds U+FFFD off Windows.
- **Cursor queries** (`ESC[6n`): the app answers, not the page. Without an answer the first prompt takes 13 s (spike), so a hidden tab or a page still loading would block the session.
  - The answer needs the cursor's position, so the app follows each session's output in a small terminal model without display. **This is new work the analysis did not count.**
  - The model must place wide characters, emoji, line wraps and resizes as xterm.js does; a test runs both over the same output.
  - The page stops answering this one query. All others (colours, device) stay with xterm.js.

## 4. Keys

`Cmd` joins the chord grammar (`Cmd+Ctrl+Alt+Shift+Key`); `Opt` is accepted for `Alt`. On Windows a chord with `Cmd` is a valid key that never fires, so one `keys.ps1` can serve both.

`resources/keys.macos.ps1` loads after the default `keys.ps1` on macOS: it clears the keys, binds the Mac set and replaces the few menu entries that name Windows. Commands, menu and toolbar stay shared.

The function keys are the same as in Nimble Commander, Midnight Commander and pwshCommander on Windows: F3 view, F4 edit, F5 copy, F6 move, F7 new folder, F8 delete. Shift+F5 (copy here) and Shift+F6 (rename) stay too. The rest:

| Action | macOS | Windows | Nimble Commander |
|---|---|---|---|
| Drives, left / right | F1 / F2 | Alt+F1 / Alt+F2 | same |
| Parent folder | Backspace, Cmd+Up | Backspace, Ctrl+PageUp | same |
| Open as archive | Cmd+Down | Ctrl+PageDown | same (opens any item) |
| Back / forward | Cmd+[ / Cmd+] | Alt+Left / Alt+Right | same |
| Folder history | Cmd+2 | Alt+Down | same |
| Hotlist / add folder | Cmd+3 / Cmd+B | Ctrl+D / Ctrl+Shift+D | same |
| Open in other panel | Opt+Cmd+Enter | Ctrl+Left / Ctrl+Right | same |
| Swap panels | Cmd+U | Ctrl+U | same |
| Reread | Cmd+R | F2, Ctrl+R | same |
| Select all / none / invert | Cmd+A / Opt+Cmd+A / Ctrl+Cmd+A | Ctrl+A / Ctrl+Num- / Num* | same |
| Select / deselect by mask | Cmd+= / Cmd+- | Num+ / Num- | same |
| New folder, second key | Shift+Cmd+N | | same |
| Delete, second key | Cmd+Backspace | Del | same (Trash) |
| Delete permanently | Shift+F8, Opt+Cmd+Backspace | Shift+F8, Shift+Del | Shift+F8 |
| Pack / unpack | F9 / Opt+F9 | Alt+F5 / Alt+F6 | F9 packs |
| Find files | Cmd+F, Opt+F7 | Alt+F7 | Cmd+F |
| Go to file | Cmd+G | Ctrl+G | |
| Copy, paste files | Cmd+C, Cmd+V | Ctrl+C, Ctrl+V | same |
| Move copied files here | Opt+Cmd+V | Ctrl+X, then Ctrl+V | same |
| Copy paths | Opt+Cmd+C | Ctrl+Shift+C | same |
| Sort by name, extension, time, size | Ctrl+Cmd+1 … 4 | Ctrl+F3 … F6 | same |
| Hidden files | Shift+Cmd+. | Ctrl+H | same |
| Gallery | Ctrl+5 | Ctrl+Shift+F1 | same |
| Terminal | Opt+Cmd+O | Ctrl+O | same |
| Quick Look | Cmd+Y | | same |
| Get Info | Cmd+I | Alt+Enter | |
| macOS menu | Shift+Cmd+F10 | Ctrl+Shift+F10 | |
| New / close session | Cmd+T / Cmd+W | Ctrl+N / | same (tabs) |
| Name / path to command line | Cmd+Enter / Shift+Cmd+Enter | Ctrl+Enter / Ctrl+Shift+Enter | |
| Settings, palette, jobs, agent | Cmd+, · Shift+Cmd+P · Cmd+J · Shift+Cmd+A | the same with Ctrl | Cmd+, |

Rules:
- Cmd chords work while the terminal has the focus, except Cmd+C, Cmd+V and Cmd+A, which act on its text. Ctrl chords go to PSReadLine there, so nothing is taken from it.
- In a text field, Cmd chords that edit text (copy, paste, undo, Cmd+Backspace, Cmd+arrows) stay with the field.
- Nothing is bound to Ctrl+arrows (Mission Control) or to Cmd+Q, Cmd+H, Cmd+M and Cmd+Tab (macOS).
- Option types special characters, so quick search and the dialogs' Opt+letter keys read the physical key.
- Function keys need Fn unless the user changes a macOS setting. The introduction says so, the F-key bar can be clicked, and each file operation is also in the item menu.

Nimble Commander is GPL: we take key choices from its documentation, never code.

## 5. macOS menu

The action `shellMenu` opens a native menu for the selected items: Open With ▸ (the applications macOS names for them), Reveal in Finder, Quick Look, Get Info, Share ▸, Tags, Copy, Move to Trash, and the Services and Quick Actions macOS adds.

It is **not Finder's own menu**: macOS has no way for another app to show that one. Entries that apps add to Finder through a Finder extension (some cloud and Git tools) will not appear. Nimble Commander has the same limit.

The app builds the menu, as Windows' menu is drawn natively today. What changes files and can be an ordinary command is one: Move to Trash is typed in the session like F8.

## 6. Images

| Task | macOS |
|---|---|
| Show images in the viewer | WKWebView itself, which also reads HEIC and TIFF |
| Convert, resize, rotate (JPEG, PNG, TIFF, GIF, BMP, HEIC), read camera raws | `sips`, part of macOS |
| WebP, AVIF, video, audio | ffmpeg, as on Windows (`brew install ffmpeg`) |
| Facts and metadata | The managed EXIF reader, `sips -g`, `ffprobe` |
| Contact sheets, target file size | ffmpeg for the sheet; the size search stays ours and calls `sips` |

`Convert-PcImage` and `Edit-PcImageMetadata` keep their parameters. What `sips` cannot do fails with a clear message and names ffmpeg. Both are programs, so conversion works in background jobs. `sips` starts a process per image: slower than WIC for large batches, accepted.

Not verified yet: the exact formats and options of `sips` on macOS 14 and later. The first step of that issue is a check on a Mac; what is missing goes to ffmpeg.

## 7. What a Mac does differently

| Area | Behaviour |
|---|---|
| Drives | `/`, the home folder, volumes in `/Volumes`, plugin drives. No Registry, Cert or Network drive; mounted shares are volumes |
| Paths | `/`. A `\` is an ordinary character in a name |
| Icons, thumbnails | The app gets them from macOS (`NSWorkspace`, Quick Look) and caches them as on Windows |
| Trash | F8 as on Windows. A volume without a Trash: the app asks before deleting |
| File clipboard | macOS has no "cut" for files. Opt+Cmd+V moves what was copied, as in Finder |
| Marked downloads | Windows writes `<file>:Zone.Identifier`. On macOS that would create a real file, so the attribute `com.apple.quarantine` is used instead |
| Protected folders | macOS asks once for Desktop, Documents, Downloads and volumes, in the app's name. A refused folder shows how to allow it |
| Cloud folders | No states yet, but never read a file that is only online: no thumbnails, media columns, checksums or index under `~/Library/CloudStorage` and iCloud Drive unless the user asks |
| Licence | Personal, evaluation, business and licence keys as on Windows. `device_join` answers "none" |
| Run as administrator | Not offered. `sudo` works in the terminal |

## 8. Plugins

`plugin.psd1` gets `Platforms` (`'Windows'`, `'macOS'`; missing means Windows, for plugins made before). The loader skips others with a message, and `Test-PcPlugin` checks it.

| Shipped plugin | macOS |
|---|---|
| Checksums, Containers, DirSync, DiskUsage, Git, MultiRename, Azure, S3 | Phase 2 |
| OhMyPosh, Processes, Repository | Phase 2, with changes |
| ShellExtensions | Phase 2: Terminal and Finder instead of Windows Terminal and Explorer |
| Media | Phase 3 |
| CloudDrives | Later |
| Services | Windows only |

## 9. Release

Developer ID signature, hardened runtime, notarization, a `.dmg` for arm64, and a second update feed beside `win-x64`. Both platforms are released from one tag with one version.

## 10. Risks that remain

| Risk | Answer |
|---|---|
| The terminal model and xterm.js disagree on the cursor | The comparison test; colours and other queries stay with the page |
| A new .NET reads the wake byte differently. The spike ran pwsh 7.6; Homebrew has 7.7 | macOS CI runs the wake tests on both |
| Windows breaks while code moves | Phase 1 changes no behaviour, and its pull requests keep the Windows tests unchanged |
| WKWebView draws or plays something differently | Terminal, video, PDF and fonts are checked in phase 2 before release |
| GitHub had no arm64 machine for two runs in a row | The macOS job is not a required check until it has been reliable for some weeks |
