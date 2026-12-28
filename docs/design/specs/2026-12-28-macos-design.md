# pwshCommander on macOS: design

Status: decided 2026-12-28, not started. Reviewed and corrected the same day. Background: the [analysis](2026-12-21-macos-support-analysis.md) (options, inventory, risks) and the [spike](../plans/2026-12-27-macos-spike.md) (the bridge drives pwsh on a Mac). Order of work: the [plan](../plans/2026-12-28-macos.md).

## 1. Decisions

| Question | Decision |
|---|---|
| Support macOS? | Yes, in this codebase |
| Processors | Apple silicon only. macOS 27 no longer runs on Intel |
| PowerShell | Installed by the user, **7.6 or later** on macOS (7.4 and 7.5 went out of support on 2026-11-10). The app finds it and explains how to get it. Windows keeps its minimum |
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
- Small macOS implementations live in the portable assembly and call macOS through P/Invoke and the Objective-C runtime, without a native library of ours.
- Paths of providers use `/` on macOS, those of our own drives and stores too. One helper joins and splits them.

**App**
- A `platform` module with a Windows and a macOS side: terminal, transport, folders, secrets, shell integration, drops. The `windows` crates become dependencies of the Windows target only.
- Folders: settings in `~/Library/Application Support/pwshCommander`, caches in `~/Library/Caches/pwshCommander`, logs in `~/Library/Logs/pwshCommander`.

**Page**
- The app tells it the platform once, before the store starts. Path functions, texts and default keys follow it.
- Default settings that differ (the F4 editor: `open -t {path}`) are in `config-defaults.macos.json`, laid over `config-defaults.json`.

**Who calls macOS**

What a command in the session needs is done in the bridge, so it also works in scripts and background jobs. What only shows something is done by the app. The page's requests stay the same: the app answers those marked "app" itself on macOS and does not send them to the session.

| Function | Side | macOS |
|---|---|---|
| Trash | Bridge | `NSFileManager` |
| Clipboard with files (`Set-PcClipboard`, paste) | Bridge | `NSPasteboard` |
| Mark of downloaded files | Bridge | attribute `com.apple.quarantine` |
| Is a file online only? | Bridge and app | `lstat`, flag `SF_DATALESS` |
| Credentials of plugins | Bridge | Keychain, items of their own |
| Keys of the agent | App | Keychain, items of their own |
| Icons (`icons`), thumbnails (`thumbs`), fonts (`fonts`) | App | `NSWorkspace`, Quick Look, Core Text |
| macOS menu, Quick Look, Get Info | App | §5 |
| Drag out, drops into the window | App | AppKit; the drop then runs as a command in the session |

## 3. Session

- **Start:** `pwsh` is looked up in the setting, then `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/local/microsoft/powershell/7`, `~/.dotnet/tools`.
- **Environment:** an app started from Finder does not have the user's `PATH`. `pwsh -Login` is not enough: it reads `/etc/profile` and `~/.profile`, but not the zsh files most Macs use. So the app runs the user's shell once (`$SHELL -ilc`, at most 5 s) and takes over its environment. If that fails, it starts pwsh with `-Login`. It sets a UTF-8 `LANG` when there is none.
- **Transport:** a Unix socket in a folder with mode 0700 below the user's temporary folder, with a path under 104 bytes (macOS's limit). The app takes the peer's process id from the socket (`LOCAL_PEERPID`) and compares it with pwsh's.
- **Wake:** the bridge sends `{t:'wake'}` and the app writes the byte `FF` into the terminal while the session is at the prompt. `init.ps1` binds U+FFFD off Windows.
- **Cursor queries** (`ESC[6n`): the app answers, not the page. Without an answer the first prompt takes 13 s (spike), so a hidden tab or a page still loading would block the session.
  - The answer needs the cursor's position, so the app follows each session's output in a terminal model without display. **This is new work the analysis did not count.**
  - The model must place the cursor as xterm.js does: the same Unicode 11 widths, line wraps, and rows that come back from the scrollback when the window grows. A test runs both over the same output. xterm.js's ConPTY mode (`windowsPty`) is off on macOS.
  - Fallback if no library matches after a resize: the page reports its cursor once after each resize, and the model takes it over.
  - The page stops answering this one query. All others (colours, device) stay with xterm.js.

## 4. Keys

`Cmd` joins the chord grammar (`Cmd+Ctrl+Alt+Shift+Key`); `Opt` is accepted for `Alt`. On Windows a chord with `Cmd` is a valid key that never fires, so one `keys.ps1` can serve both.

`resources/keys.macos.ps1` loads after the default `keys.ps1` on macOS: it clears the keys, binds the Mac set and replaces the few menu entries that name Windows. Commands, menu and toolbar stay shared.

### How a key is recognised

The typed character does not work on a Mac: Option changes it (Opt+A types `å`), and `[`, `]` and `=` are not keys of their own on a Swiss German keyboard. For chords with Cmd, Ctrl or Opt the page therefore uses the keyboard layout, which the app reads from macOS at the start and when it changes:

1. The key is the character it types **without** any modifier. Shift is always part of the chord.
2. If no key of the layout types a chord's character that way, the key in its US position counts. On a Swiss German keyboard `Cmd+[` is then Cmd+ü.
3. Rule 1 wins where both name the same key.

Menus and hints show the key as printed on the user's keyboard. Quick search and the dialogs' Opt+letter keys use rule 1. Windows keeps today's way.

### The Mac set

Unchanged: arrows, Page Up/Down, Home, End, their Shift forms, Enter, Shift+Enter (open with), Tab, Space, Backspace, Esc, `+` `-` `*`, F3 view, F4 edit, F5 copy, Shift+F5 copy here, F6 move, Shift+F6 rename, F7 new folder, F8 delete, Shift+F8 delete permanently, Shift+F10 item menu. F3 to F8 are also the same in Nimble Commander and Midnight Commander.

"T" marks keys that also work while the terminal has the focus.

| Action | macOS | T | Windows | Nimble Commander |
|---|---|---|---|---|
| Drives, left / right | F1 / F2 | | Alt+F1 / Alt+F2 | same |
| Parent folder | Backspace, Cmd+Up | | Backspace, Ctrl+PageUp | same |
| Root | Shift+Cmd+Up | | Ctrl+\\ | |
| Open as archive | Cmd+Down | | Ctrl+PageDown | same (opens any item) |
| Back / forward | Cmd+[ / Cmd+] | T | Alt+Left / Alt+Right | same |
| Folder history | Cmd+2 | T | Alt+Down | same |
| Hotlist / add folder | Cmd+3 / Cmd+B | T | Ctrl+D / Ctrl+Shift+D | same |
| Open in other panel | Opt+Enter | | Ctrl+Left / Ctrl+Right | same |
| Swap panels | Cmd+U | T | Ctrl+U | same |
| Next / previous focus | Ctrl+Tab / Ctrl+Shift+Tab | T | same as macOS | next tab |
| Cursor up / down, page up / down from the terminal | Ctrl+Cmd+Up / Down, with Shift | T | Ctrl+Up / Down, with Shift | |
| Reread | Cmd+R | | F2, Ctrl+R | same |
| Quick filter | Cmd+S | | Ctrl+S | |
| Select all / none / invert | Cmd+A / Opt+Cmd+A / Ctrl+Cmd+A | | Ctrl+A / Ctrl+Num- / Num* | same |
| Select / deselect by mask | Cmd+= / Cmd+- | | Num+ / Num- | same |
| View in a window | Opt+F3 | | Alt+F3 | |
| Explain | Shift+F3 | | Ctrl+Shift+F3 | |
| New folder, second key | Shift+Cmd+N | | | same |
| Delete, second key | Cmd+Backspace | | Del | same (Trash) |
| Delete permanently, second key | Opt+Cmd+Backspace | | Shift+Del | |
| Pack / unpack | F9 / Opt+F9 | | Alt+F5 / Alt+F6 | F9 packs |
| Find files | Cmd+F, Opt+F7 | | Alt+F7 | Cmd+F |
| Go to file | Cmd+G | T | Ctrl+G | |
| Copy, paste files | Cmd+C, Cmd+V | | Ctrl+C, Ctrl+V | same |
| Move copied files here | Opt+Cmd+V | | Ctrl+X, then Ctrl+V | same |
| Copy paths | Opt+Cmd+C | T | Ctrl+Shift+C | same |
| Sort by name, extension, time, size | Ctrl+Cmd+1 … 4 | T | Ctrl+F3 … F6 | same |
| Hidden files | Shift+Cmd+. | | Ctrl+H | same |
| Gallery | Ctrl+5 | | Ctrl+Shift+F1 | same |
| Thumbnails larger / smaller | Shift+Cmd+= / Shift+Cmd+- | | Ctrl+Shift+Num+ / Num- | |
| Terminal | Opt+Cmd+O | T | Ctrl+O | same |
| Quick Look | Cmd+Y | | | same |
| Get Info | Cmd+I | | Alt+Enter | |
| macOS menu | Shift+Cmd+F10 | | Ctrl+Shift+F10 | |
| New / close session | Cmd+T / Cmd+W | T | Ctrl+N / | same (tabs) |
| Name to command line | Cmd+Enter | | Ctrl+Enter | |
| Path / folder to command line | Shift+Cmd+Enter / Opt+Cmd+P | T | Ctrl+Shift+Enter / Ctrl+P | |
| Settings, palette, jobs | Cmd+, · Shift+Cmd+P · Cmd+J | T | the same with Ctrl | Cmd+, |
| Agent / explain last error | Shift+Cmd+K / Shift+Cmd+E | T | Ctrl+Shift+A / Ctrl+Shift+E | |

Left out: Ins (select without moving on) and the number block's keys are bound but missing on most Mac keyboards; Space selects. Ctrl+X, because macOS has no "cut" for files.

### Rules

- **In the terminal only the keys marked T act**, from a fixed list (`MAC_IN_TERMINAL`). Everything else goes to the terminal, so Cmd+Backspace never deletes files while the user types a command. There, Cmd+C, Cmd+V and Cmd+A act on its text, and Cmd+Backspace, Cmd+Left and Cmd+Right edit the line.
- **In a text field** Cmd chords that edit text stay with the field.
- **In the viewer** Cmd+=, Cmd+- and Cmd+0 zoom.
- **Plugin keys** apply as written, on macOS too: Ctrl+M (rename), Ctrl+T, Ctrl+E, Ctrl+Shift+G and Ctrl+Shift+M are free in the panels. A plugin that wants another key on a Mac asks `$IsMacOS`. The shipped Processes plugin does so for Alt+Enter, which becomes Cmd+I.
- Nothing is bound to Ctrl+arrows (Mission Control), Ctrl+F1 to F8, or Cmd+Q, Cmd+H, Cmd+M, Cmd+Tab and Cmd+Space (macOS). Shift+Cmd+A is avoided: macOS searches manual pages with it.
- Function keys need Fn unless the user changes a macOS setting. The introduction says so, the F-key bar can be clicked, and each file operation is also in the item menu.

Nimble Commander is GPL: we take key choices from its documentation, never code.

## 5. macOS menu

The action `shellMenu` opens a native menu for the selected items: Open With ▸ (the applications macOS names for them), Reveal in Finder, Quick Look, Get Info, Share ▸, Tags, Copy, Move to Trash, and the Services macOS offers for files.

It is **not Finder's own menu**: macOS has no way for another app to show that one. These will not appear, and Nimble Commander has the same limit:
- entries that apps add through a Finder extension (some cloud and Git tools);
- Quick Actions, except those that macOS also offers as a Service.

The app builds the menu, as Windows' menu is drawn natively today. What changes files and can be an ordinary command is one: Move to Trash is typed in the session like F8.

Get Info asks Finder to open its window. macOS then asks the user once whether pwshCommander may control Finder. After a "no", the app shows its own properties instead.

## 6. Images

| Task | macOS |
|---|---|
| Show images in the viewer | WKWebView itself, which also reads HEIC and TIFF |
| Convert, resize (JPEG, PNG, TIFF, GIF, BMP, HEIC), read camera raws | `sips`, part of macOS |
| WebP, AVIF, video, audio | ffmpeg, as on Windows (`brew install ffmpeg`) |
| Remove metadata, turn and mirror a JPEG without loss (`Edit-PcImageMetadata`) | Our own code, as on Windows: it edits the file's bytes and needs no image library |
| Facts | Our own EXIF reader, then `sips -g` and `ffprobe` |
| Contact sheets, target file size | ffmpeg for the sheet; the size search stays ours and calls `sips` |

`Convert-PcImage` and `Edit-PcImageMetadata` keep their parameters. What is not possible fails with a clear message and names ffmpeg. Both tools are programs, so conversion works in background jobs. `sips` starts a process per image: slower than WIC for large batches, accepted.

Not verified yet: the exact formats and options of `sips` on macOS 14 and later. The first step of that issue is a check on a Mac; what is missing goes to ffmpeg.

## 7. What a Mac does differently

| Area | Behaviour |
|---|---|
| Drives | `/`, the home folder, volumes in `/Volumes`, plugin drives. No Registry, Cert or Network drive; mounted shares are volumes |
| Paths | `/`. A `\` is an ordinary character in a name. PowerShell's own cmdlets may not handle it (PowerShell issue 3666, closed; not known whether it was fixed): checked first on a Mac, and documented as a limit if so |
| Upper and lower case | Usually ignored, as on Windows. A volume can be case-sensitive: file operations then follow the volume, so `a` and `A` are two files |
| Trash | F8 as on Windows. A volume without a Trash: the app asks before deleting |
| File clipboard | macOS has no "cut" for files. Opt+Cmd+V moves what was copied, as in Finder |
| Marked downloads | Windows writes `<file>:Zone.Identifier`. On macOS that would create a real file, so the quarantine attribute is used instead |
| Protected folders | macOS asks once for Desktop, Documents, Downloads and volumes, in the app's name. A refused folder shows how to allow it |
| Cloud folders | No states yet, but never read a file that is only online: no thumbnails, media columns, checksums, facts, text search, look into archives, or index, unless the user asks |
| Agent | Approval cards also mark `sudo`, `rm` with `-r` and `-f`, and other macOS commands that delete or change the system; "outside panels" works with `/` paths. Until then the agent pane is off on macOS |
| Licence | Personal, evaluation, business and licence keys as on Windows. `device_join` answers "none" |
| Run as administrator | Not offered, and nothing in the app offers it. `sudo` works in the terminal |

## 8. Plugins

`plugin.psd1` gets `Platforms` (`'Windows'`, `'macOS'`; missing means Windows, for plugins made before). The loader skips others with a message, and `Test-PcPlugin` checks it.

| Shipped plugin | macOS |
|---|---|
| Checksums, Containers, DirSync, DiskUsage, Git, MultiRename | Phase 2 |
| Azure, S3 | Phase 2 |
| OhMyPosh, Processes, Repository | Phase 2, with changes |
| ShellExtensions | Phase 2: Terminal and Finder instead of Windows Terminal and Explorer |
| Media | Phase 3 |
| CloudDrives | Later |
| Services | Windows only |

## 9. Release

Developer ID signature, hardened runtime, notarization, a `.dmg` for arm64, and a second update feed beside `win-x64`. Both platforms are released from one tag with one version. The Mac build is a job of its own: if Apple's notarization is down, the Windows release still goes out and the Mac job runs again later.

This needs an Apple Developer Program membership of zemires GmbH. Enrolment of a company takes time, so it starts with phase 1.

## 10. Risks that remain

| Risk | Answer |
|---|---|
| The terminal model and xterm.js disagree on the cursor | The comparison test, and the fallback in §3 |
| A new .NET reads the wake byte differently, or the user's locale is not UTF-8. The spike ran pwsh 7.6; Homebrew has 7.7 | macOS CI runs the wake tests on both, and once with `LC_ALL=C` |
| Keys the user presses during a cursor query get lost (not covered by the spike) | A test of its own with the session; PSReadLine's Vi mode too |
| Windows breaks while code moves | Phase 1 changes no behaviour, and its pull requests keep the Windows tests unchanged |
| WKWebView draws or plays something differently | Terminal, video, PDF and fonts are checked in phase 2 before release |
| An update replaces the bridge while sessions have it loaded | The update closes the sessions first or is refused; tested with the release |
| GitHub had no arm64 machine for two runs in a row | The macOS job is not a required check until it has been reliable for some weeks |
