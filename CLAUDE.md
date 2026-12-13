# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

pwshCommander: a Windows two-panel file manager (Total Commander style) whose engine is a hosted **PowerShell 7** session.

- Two file panels sit on top, and a real pwsh terminal sits below; the terminal replaces TC's command line.
- **Every UI action runs in that pwsh session** as an ordinary command: copy, move, rename, delete, mkdir, open and edit. Each one is echoed and added to history. Directory listings also come from pwsh (`Get-ChildItem`), so every provider works (FileSystem, Registry, Cert, Env…).
- Selection variables are live in the session: `$sel`, `$selPaths`, `$cur`, `$other`, `$otherPaths`, `$target` (the inactive panel's dir) and `$source`.
- Everything is keyboard-first, with Total Commander's default keys. Performance is a primary requirement.

## Commands

- `pnpm install`: its root `postinstall` downloads the Electron binary (`node_modules/electron/install.js`), because the electron package does not do it itself. When the dependency graph changes, pnpm can create a new electron copy with no binary, and electron-vite then fails with "Electron uninstall". If pnpm skipped the script ("Already up to date"), run `pnpm run postinstall`.
- `pnpm bridge`: build the C# bridge into `resources/bridge`. `dev`, `build` and `test:int` run it for you.
- `pnpm dev`: run the app with HMR.
- `pnpm build` then `pnpm start`: production build and preview.
- `pnpm dist`: Windows installer via electron-builder (`electron-builder.yml`) → `dist/pwshCommander-Setup-<version>.exe`, plus `dist/win-unpacked/` to run without installing. `pnpm dist:dir` builds only the unpacked app.
  - The bridge and `icon.ico` are extra resources (`process.resourcesPath`), and node-pty is unpacked from the asar.
  - `npmRebuild: false`, because node-pty's prebuilds are used.
  - Renderer libraries are devDependencies since Vite bundles them; only node-pty is a runtime dependency.
  - Not code-signed. Target machines need PowerShell 7 on PATH.
- Release: push a tag `v<semver>` on a commit of `main` (`git tag v0.6.0 origin/main; git push origin v0.6.0`); no commit or PR is needed. package.json keeps the placeholder version `0.0.0-dev`: `.github/workflows/release.yml` (windows-latest) writes the tag's version into it (`npm pkg set`, not committed) before building, so electron-builder and `app.getVersion()` see it. A tag that is not semver, or whose commit is not on `main`, fails. The workflow runs typecheck, lint, unit and integration tests and `pnpm dist`, then creates the GitHub release with the installer and a zip of `win-unpacked` (a tag with `-`, e.g. `v0.2.0-beta.1`, makes a prerelease). A manual run builds the same with an optional `version` input (default `0.0.0-ci.<run number>`) and keeps the files as a workflow artifact only. Actions are pinned to commit SHAs.
  - Its `publish-feed` job (tags only, GitHub environment `release`) uploads the update feed (`latest.yml`, the installer, its `.blockmap`) to the blob container `public` of `zmrsp1stcoreshare1` under `pwshCommander-releases/win-x64/`, files first and `latest.yml` last (no-cache), then checks both the storage URL and `https://public.zemires.io/pwshCommander-releases/win-x64/latest.yml` announce the version. It signs in to Azure with OIDC: the environment needs the secrets `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, and that app a federated credential for this repository's `release` environment with blob write access on the container.

Automatic updates (`src/main/updater.ts`, as in zemires-ishin): electron-updater with the generic provider. `electron-builder.yml`'s `publish` URL goes into `resources/app-update.yml`; `PWSHCMD_UPDATE_URL` overrides it (https, or http on loopback: `resolveFeedUrl(env, yml, isPackaged)` in `src/shared/update.ts`), also in unpackaged runs; a packaged app honours the variable only when it points at loopback (127.0.0.1, localhost, [::1]), so the environment cannot redirect updates to another server. The packaged app checks 5 s after start and every 4 h, downloads in the background (SHA-512 checked, differential via blockmaps) and sends `UpdateState` (`IPC.updateChanged`). The top bar then shows "Update x · Restart" (`installUpdate` action, with a confirm); the About dialog and the palette ("Check for updates") show the state. Installing first disposes the pwsh session and waits for pwsh to exit, because pwsh holds the bridge dll in resources; quitting the app installs a downloaded update too. Testing locally: serve a feed built with `-c.extraMetadata.version=<higher> -c.directories.output=<dir>` on 127.0.0.1 and start the unpacked app with `PWSHCMD_UPDATE_URL`; force-stop it afterwards (a normal quit would install), and remove the `pending` folder in `%LOCALAPPDATA%\zemires-pwshcommander-updater`.
- `pnpm test`: unit tests (vitest, pure renderer logic in `src/renderer/src/lib`).
- `pnpm test:int`: integration tests. They spawn real `pwsh.exe` under ConPTY with the built bridge. Run these after any change to the bridge, `init.ps1` or `session.ts`.
- Single test: `pnpm exec vitest run -t "copies via"`. Add `--config vitest.int.config.ts` for integration tests.
- `pnpm typecheck`, `pnpm lint` (oxlint).

A running app loads `resources/bridge/PwshCommander.Bridge.dll` into its pwsh, so stop the app before `pnpm bridge`.

## Architecture

There are three processes, plus the pwsh child:

1. **Electron main** (`src/main`):
   - `session.ts` (`PwshSession`) spawns `pwsh -NoExit -Command ". 'resources/bridge/init.ps1'"` under ConPTY with `node-pty`.
   - It also runs a per-session named-pipe **server**. The bridge connects back to it using `$env:PWSHCMD_PIPE`.
   - The protocol is newline-delimited JSON, typed in `src/shared/protocol.ts`. On the bridge side, `JsonLines.cs` is the one transport for this pipe and the admin helper's.
   - Every request settles. Main sends nothing on a connection until its `hello` carries `term.pid` (else it drops the connection). Main rejects all pending requests when the pipe closes, and fails a request after its op's timeout (`REQUEST_TIMEOUTS`: 30 s by default, none for `run`, `cd` and `shellMenu`). The bridge (`Engine.Handlers` + `Respond`) answers every request that has an id, also a malformed one (`ok:false`).
   - `index.ts` coalesces PTY output (one IPC message per tick) and exposes IPC (`src/shared/ipc.ts`).
   - The renderer can type into a full pwsh session, so main guards it (`ipcGuard.ts`, unit-tested):
     - Every channel is registered through `handle`/`on` in `index.ts`, which reject a call whose `senderFrame` URL is not the app's own page (`isAppUrl`: the built `index.html` as a `file:` URL, or the `ELECTRON_RENDERER_URL` origin under HMR) and parse the arguments first (integers for ids and terminal sizes, strings, string arrays, `PanelSnapshot`, `IconRequest[]`; a bad shape rejects the invoke, or is logged and dropped for `send`).
     - `IPC.request` accepts only `RENDERER_OPS` (`list`, `drives`, `read`, `dirSize`, `run`, `cd`, `media`, `jobStop`, `clipboard`). `icons` and `shellMenu` are sent by main itself, and so is `overwrite` (through `IPC.overwriteAnswer(sessionId, ask, answer)`, to the session that asked, not the active one). A new op the renderer sends must be added there.
     - `saveConfig` keeps only `DEFAULT_CONFIG` keys whose value has the default's type.
     - Every web contents (`web-contents-created`) refuses navigation (`will-navigate`; only the dev server's own origin under HMR), new windows (`setWindowOpenHandler` → deny) and `<webview>` (`will-attach-webview`; `webviewTag: false`).
   - `configFiles.ts` (`ConfigFiles`) reads and writes config.json, keys.ps1 and session.json. Writes are atomic (`writeFileAtomic`: `<file>.tmp`, then renamed over the file; in place only if the rename is refused, e.g. a locked file).
2. **Renderer** (`src/renderer`, sandboxed, `window.pc` from the preload):
   - `store/` holds all state and every action (TC keymap → action id → PowerShell from `lib/ps.ts`). Components import `store` and the types from `./store` (`store/index.ts`), where `class Store extends StoreCore` binds the modules' functions as its methods:
     - `core.ts` (`StoreCore`): the state, `set`/`setPanel`, `run`, `flash`, dialogs, focus, `syncShell`, `scheduleSelection` and the internal fields.
     - `sessions.ts` (startup, bridge events, session tabs, jobs, updates), `panels.ts` (load/reload, cursor and selection, quick filter/search, sort, rename, item menus), `listPopup.ts`, `operations.ts` (copy/move, delete, pack/unpack, find, drives and their dialogs), `viewer.ts`, `actions.ts` (`ACTION_TITLES`, the action table, `dispatch`), `types.ts`.
     - Module functions are `export function name(this: Store, …)`, so their bodies read like methods; a new one is added to its module and bound in `index.ts`.
     - Panels and the list popup share `lib/cursor.ts`, a pure cursor and selection model (moves, toggle, ranges, select to, all, invert; `..` is not selectable).
   - `Panel.tsx` is a hand-rolled virtualized list (fixed-height rows, derived from the list font size).
   - `Terminal.tsx` is xterm.js with the WebGL renderer.
3. **Bridge** (`bridge/PwshCommander.Bridge`, C# `net8.0-windows` with WPF, loaded *inside* the user's pwsh):
   - `init.ps1` is **dot-sourced at global scope** on purpose. Its functions and scriptblocks bind to the user's global session state, so a module `.psm1` would break this.

Threading rule (the earlier prototype at `D:\lolochristen\pwshTerminal` failed on this): **never touch the main runspace from a non-pipeline thread.** While PSReadLine waits at the prompt, the runspace is busy. The design has two lanes:

- **Main lane** (`Engine.cs` + `init.ps1`), used for `run` and `cd`:
  - Requests are queued.
  - While PSReadLine is reading (tracked by our `PSConsoleHostReadLine` wrapper), the bridge writes the chord `Ctrl+Alt+Shift+F24` into its own console input buffer (`Native.cs`, `WriteConsoleInput`).
  - PSReadLine runs our key handler on the pipeline thread, and that handler drains the queue.
  - `typed` requests run with `RevertLine` / `Insert` / `AcceptLine`, exactly as if the user typed them. The user's partial input is saved and restored afterwards.
  - The reply is sent when the next prompt arrives, with `success = $?`.
  - `silent` requests (`cd` from panel navigation, coalesced) are dot-sourced and followed by `InvokePrompt()`.
  - If a user command is running, requests wait for the next prompt.
- **Background lane** (`Lister.cs`): a `RunspacePool` in the same process handles `list`, `drives` and `read`. It never blocks the prompt.
  - It does **not** see PSDrives the user defines in the main session.
- **Selection:** the app pushes `sel` snapshots and the bridge exposes them as `LazyVariable`s (`PSVariable` subclasses computed on read).
- **Events back to the app:**
  - `hello`
  - `prompt` (the panels reload, keeping cursor and selection by name)
  - `busy`
  - `loc` (from `LocationChangedAction`; the active panel follows a terminal `cd`)

Several sessions (terminal tabs):
- Main keeps a `Map` of `PwshSession`s by id plus the active id. `start` (once per renderer load; it disposes any old sessions) creates session 1 in home; `sessionNew(cols, rows, cwd)` adds one (cwd if it is an existing folder, else home); `sessionClose`, `sessionActivate`. PTY output and bridge events carry the session id (`{id, data}`, `{id, e}`), `ptyWrite`/`ptyResize` take it. `request`, `setSelection`, `icons` and `shellMenu` go to the **active** session. Window close and the updater dispose all of them.
- Store: `sessions: SessionInfo[]` and `activeSession`; the top-level `ready`/`busy`/`psVersion`/`admin`/`jobs`/`progress` mirror the active session (`updateSession`). `shellLocation` is a per-session map behind a getter. Events from any session update its record and reload the panels on `prompt`; only the active one's `loc` moves a panel, and only its `keys` count. Only the first `hello` opens the start folders; a later session's `hello` runs `syncShell` (it starts in the active panel's folder when that is on disk).
- `switchSession`: the active panel goes to the session's location (`cd: false`), the other panel stays, and the selection is pushed to that session. `closeSession` asks first while a command runs; the last session cannot be closed; a session whose pwsh exits (`exit` typed) drops its tab. Palette actions `newSession` (Ctrl+N), `closeSession`, `nextSession`, `prevSession`.
- UI (`Terminal.tsx`): one xterm per session, stacked in `.terminal-host` (inactive ones `visibility: hidden`, so they keep fitting and keep scrollback). Output goes through `store.attachTerminal` (buffered until the xterm exists). With one session a small "+" floats top right; with more, a 22px tab bar shows each location (`lib/sessions.ts` `sessionLabel`, `~` for home, ellipsis at the start, max 160px), a busy dot, × (middle click closes too) and the "+".

Sync rules in `store/` (`panels.ts`, `core.ts`):
- Navigating the *active* panel sends `cd`, which keeps pwsh's location on the active panel.
- `shellLocation` is set optimistically, so the resulting `loc` event is a no-op.
- When the shell is in the panel's dir, generated commands use relative names. Selections of more than three items use `$selPaths`.

## Keyboard

All key mappings, named commands and the item context menu come from **`keys.ps1`**, a PowerShell DSL the user edits:
- Two files, both loaded every time: `resources/keys.ps1`, the shipped default (an extra resource when packaged, next to the bridge folder; replaced on update, never copied), then the user's `%APPDATA%\pwshCommander\keys.ps1`, an overlay holding only their changes.
- Main (`ensureKeysFile`) creates the user file from `USER_KEYS_TEMPLATE` (`src/shared/keysfile.ts`, comments only), carrying over any legacy `config.json` `keys`/`commands` as overlay lines (`""` → `Remove-PcKey`). Earlier versions copied the whole default there; such a copy (`isOldFullCopy`, by its old header) would hide every new default, so it is renamed to `keys.ps1.bak` (`.bak-<n>`) and replaced by the template, and the next session's terminal says so once (`SessionOptions.keysMigrated` → `$env:PWSHCMD_KEYS_MIGRATED`).
- DSL: `Set-PcKey <chord> <action | { PowerShell }> [-Title] [-Silent] [-Terminal]`, `Add-PcCommand <name> { … }`, `Add-PcMenuItem <title> <action | { … }> [-Extension a,b] [-File] [-Directory]`, `Add-PcMenuItem -Separator`. A string is a UI action id (the `actions` in `store/actions.ts`) or a command name. A scriptblock is sent as text and runs typed in the session, with the selection variables available.
- Overriding: a later `Set-PcKey` of the same chord wins (in `keymapFromDef`); `Add-PcCommand`/`Add-PcMenuItem` with an existing name/title (case-insensitive) replace it in place, else append; `Add-PcMenuItem … -Before|-After <title>` (separators too) inserts next to that entry instead, moving an existing one of the same title (a missing anchor is an error, then it behaves as without it). `Remove-PcKey <chord[]>` is sent as a `{chord, remove}` entry, so the renderer compares normalized chords in order; `Remove-PcCommand`/`Remove-PcMenuItem` drop entries in the bridge (an unknown one is an error); `Clear-PcKeys [-Keys] [-Commands] [-Menu]` drops all defined so far. `menuFor` tidies separators a removal leaves.
- Loading: `init.ps1` defines the DSL and `$__pcLoadKeys`, and dot-sources it after `startup.ps1`. It runs the default file, then the user's (`$__pcKeysPath` from `$env:PWSHCMD_KEYS`; empty or missing = none), statement by statement from the AST, so each bad line is reported with its line number (prefixed `keys.ps1 (default)` or `keys.ps1`) and the rest still loads. It promotes new functions and variables to global scope, because a reload runs inside the wake handler's function scope. `Publish-PcKeys` → `Engine.SendKeys` → event `{t:'keys', def}` (with `defaultPath` and `path`).
- Renderer: `keymapFromDef`/`normalizeChord` (`lib/keys.ts`). Scriptblock keys become `ps:<n>` actions; `store.dispatch` accepts action ids, command names and `ps:<n>`. Errors and unknown actions flash and are written to the terminal. `DEFAULT_KEYS` is only the fallback until keys.ps1 loads, or when it defines no keys. An integration test asserts the shipped file equals it, so change both together.
- Palette actions "Reload key mappings and menu" (`reloadKeys`, a silent `. $__pcLoadKeys`), "Edit key mappings" (`editKeys`, `IPC.openKeys`, the user's file) and "View default key mappings" (`viewDefaultKeys`, the default file in the F3 viewer). The F-key bar shows F3–F8 as bound, using `-Title` when given, then Terminal (Ctrl+O), New tab (whatever key is bound to `newSession`, none shown if unbound) and Commands.
- Item context menu (`ContextMenu.tsx`, `lib/menu.ts` `menuFor`): opened by a right click on a row, by Shift+F10 or by the ContextMenu key. Right-clicking an unselected item makes it the only target; on a selected item the targets are the selection. An entry shows only if every target matches its `-Extension`/`-File`/`-Directory`.
- Windows (Explorer) context menu: the `shellMenu` action (Ctrl+Shift+F10, the "Windows menu…" item) or Shift+right click (with Shift's extended verbs). The same targets apply; on `..` it is the panel's folder; FileSystem only. Main converts the point to physical screen pixels and passes the HWND (`IPC.shellMenu`), and the bridge's `shellMenu` op (`ShellMenu.cs`) shows `IContextMenu` with `TrackPopupMenuEx`. This runs on its own STA thread with a hidden owner window that forwards `IContextMenu2/3` messages for submenus. Verbs run synchronously, then the panels reread. "rename" is handed back so the app renames in place.
- `properties` (Alt+Enter) uses the same op with `verb: 'properties'`, which invokes the verb without showing a menu. The sheet opens on a shell thread, so focus goes back to the app only if no window has taken the foreground after 1.5 s.
- Keyboard-opened menus (Shift+F10, Ctrl+Shift+F10, Alt+Enter) act on the selection, or else on the cursor item (`menuTargets` with no index). Only a right click on an unselected row replaces the selection.

TC defaults (`DEFAULT_KEYS` = the shipped keys.ps1):
- F3–F8, Shift+F6
- Ins/Space, Num+/Num-/Num*, and + - * on the main keyboard too: "Expand Selection" / "Shrink Selection" (a mask, default `*.*`) and invert, files and folders alike (`..` never). While text the app put on the command line (Ctrl+Enter…) waits there, keys bound to a plain character type it instead (`store.commandLinePending`, in `App.tsx`). Space on a folder also calculates its size (`dirSize` op, .NET enumeration in `Lister.cs`, no junctions followed). The result shows in the Size column and the status totals, and is kept per panel until it navigates away.
- Alt+F1/F2, Ctrl+R. The drive menu also opens from the drive button left of the path in each panel header (`panel-drive`). A drive picked there (Alt+F1/F2; `store.openDrive`, `lib/drives.ts`) opens the other panel's folder when that panel is on the same drive, else the last folder either panel listed on that drive (`lastDirs`, by `driveKey`, this run only), else its root; a folder that no longer lists is skipped quietly.
- Ctrl+Left/Right, Ctrl+U
- Ctrl+Enter, Ctrl+P
- Ctrl+F3…F6, Ctrl+D, Alt+F7

Extra bindings:
- Folder history, per panel, like a browser's (`lib/history.ts`, `store.historyStep`/`goHistory`/`historyMenu` in `panels.ts`): Alt+Left (`back`), Alt+Right (`forward`), Alt+Down or the clock button in the panel header (`folderHistory`, a menu newest first). Every successful `load` adds its folder (`visit`; the current one again is a no-op, a visit after going back drops the forward part, at most 50); back/forward load with `historyIndex`, which moves there instead (`moveTo`) and focuses the child folder when going up (`focusAfter`). An entry that no longer lists is dropped with a message. Saved in session.json (`leftHistory`/`rightHistory`, `parseHistory`) and restored at `init`; Ctrl+U swaps the histories with the panels.
- Ctrl+O toggles focus between the panels and the terminal.
- Ctrl+Shift+P opens the command palette.
- Ctrl+S opens the quick filter box under the active panel. It hides non-matching items (`quickPattern`/`arrange` in `lib/entries.ts`/`store/panels.ts`): plain text matches anywhere in the name, `*`/`?` make it a whole-name mask, and `;` separates alternatives. Enter keeps the filter (shown as a chip in the panel header), Esc clears it, and it resets when the panel changes folder.
- Quick search: any Alt+<character> not bound to an action (Alt+S included) opens it seeded with that character (`altSearchChar` in `lib/keys.ts`; Ctrl+Alt is excluded because it is AltGr). Further keys, with or without Alt, extend the term. It filters nothing and jumps to the first name starting with the text (`*` to match inside names); Up/Down jump to the previous/next match (`findMatch`), Enter opens the item.
- Ctrl+N opens a new PowerShell session (terminal tab), also while the terminal has focus: keys bound to `toggleTerminal`, `newSession`, `closeSession`, `nextSession` or `prevSession` are taken from the terminal too (`IN_TERMINAL` in `Terminal.tsx`).
- Ctrl+J opens the jobs dropdown (Del cancels the selected job). Shift+Enter in the copy, move and delete dialogs runs the operation as a job.
- Dialog accelerators (`Accel.tsx`, `lib/accel.ts`), as in Windows: a label written with `&` (`<Mn>Find &text</Mn>`, or `<Mn k="o">` for a label from the store) underlines that letter, and its control carries `data-accel="<letter>"`. The dialog's `onKeyDown` calls `handleAccel` first: Alt+<letter> (not Ctrl+Alt, which is AltGr) toggles a checkbox without moving the focus (unless the toggle disabled the focused field), clicks a button, or focuses an input/select. Used in Find files (Alt+T checks "Find text" and moves to its box), Settings and the input dialogs' option (Alt+O). Keep letters unique within a dialog.

Overwriting (copy, move, paste, drop, pack, unpack/extract, their jobs):
- File-system copy and move are typed as `Copy-PcItem` / `Move-PcItem` (`TransferCmdlets.cs`; other providers keep `Copy-Item -Recurse` / `Move-Item`, `ps.copyCmd`/`moveCmd` with `fileSystem` false). Destination as Copy-Item: an existing folder receives the items, one item gets the path itself (rename), several items a new folder. Folders merge into existing ones; Move-PcItem moves with `File.Move`/`Directory.Move` (copy and delete across volumes) and leaves skipped files, and the folders holding them, in the source. Junctions are not followed (a warning says so).
- An existing target file (or zip entry, in `ArchiveOps.WriteToFs`/`WriteToZip`) goes through `OverwritePolicy.Decide` (`Overwrite.cs`): `-Force` overwrites, else `Overwrite.Ask` sends `{t:'overwrite', ask, target, src, dst, job}` and waits (100 ms steps, checking the cmdlet's `Stopping`) for the `overwrite` op (`{ask, answer}`, handled on the pipe reader thread). "Overwrite all"/"Skip all" set the policy for the rest of the command. Cancel throws `OverwriteCancelledException`: the command stops with an `OperationStopped` error ($? false, the selection stays). A stopped command (Ctrl+C, `jobStop`) sends `{t:'overwriteDone', ask}`; a closed pipe answers every question with cancel. Without the app (pwsh outside it) the item fails with "use -Force". A read-only target still fails on overwrite.
- Admin helper: there `Overwrite.Ask` sends the question over the admin pipe (`AdminHost.SendAsk`, tagged with the run id); `Invoke-PcAdmin` relays it to the app (`Overwrite.Relay`) and sends `{t:'answer'}` back to the helper's reader.
- The copy/move (`transferDialog`, so drops and the list popup too), pack and unpack dialogs have a checkbox (`Dialog.option`, Alt+O): "Overwrite existing files without asking" ("Replace existing entries…" for pack) adds `-Force` to the command and the job. Ctrl+V has no dialog, so it always asks. `Invoke-PcArchiveItem` extracts to its temp folder with `OverwritePolicy.Always` (the media view's `Media.cs` extracts on its own, also silently). keys.ps1's "Extract here" and `zip` use `Expand-PcArchive`/`Compress-PcArchive`, so they ask too. Inline rename never overwrites (an error).
- Renderer: `store.overwriteAsks` queues questions from every session (`askOverwrite`; `dropOverwriteAsks` on `overwriteDone` or a removed session). `openDialog(null)` shows the next one, so a question waits until other dialogs close. The `overwrite` dialog (`Dialogs.tsx`) shows the target, new and existing size and date ("newer"), the job's name and the session when there are several; keys Enter (Overwrite), A (all), S (Skip), K (Skip all), Esc (Cancel); a click outside does nothing. `store.answerOverwrite` → `window.pc.overwriteAnswer`.

Behavior:
- Mouse: Ctrl+click toggles an item's selection; Shift+click adds every item from the cursor item to the clicked one (`..` skipped) to the selection and moves the cursor there (`clickRow`, and `listClick` in the list popup).
- Drag and drop (Windows OLE):
  - Out: rows of FileSystem panels are `draggable` (not `..`). `dragstart` prevents the HTML drag and calls `store.startDrag`: the selection if the row is selected, else that row alone. `IPC.startDrag` (paths checked by `ipcGuard.absPaths`) → `webContents.startDrag` with `resources/icon.png`. Electron offers copy/link only, so Explorer copies (Shift there is Explorer's own move).
  - In: a panel (FileSystem or Archive) accepts only drags carrying `Files`. Text, URLs and other providers get the no-drop cursor. With Shift held, `dropEffect` is `move` (the move cursor) only when the source allows it (`allowsMove(effectAllowed)`: Explorer does). Our own copy/link drags would refuse a 'move' drop, so they keep `copy`. A `.drop-badge` in the panel ("Copy to …" / "Move to …", filled when moving) shows the mode in every case. Paths come from `webUtils.getPathForFile` (preload `pathForFile`). A folder row under the pointer is the destination, else the panel's folder (highlighted with `is-drop-target`).
  - `store.dropFiles` → `lib/drop.ts` `planDrop` leaves out items already in the destination and folders dropped into themselves. It then opens `transferDialog` as the confirmation: copy, or move when Shift is held at the drop, with Shift+Enter as a job. Every path is inlined (`pathsArg(…, Infinity)`), never `$selPaths`. A drop of the paths the last panel drag started (`dragSource`) clears that panel's selection on success.
- Clipboard (in panels):
  - Ctrl+C (`clipboardCopy`) and Ctrl+X (`clipboardCut`) type `Set-PcClipboard -LiteralPath <paths> [-Cut]` for the selection or the cursor item, FileSystem only (`store.toClipboard`).
  - The cmdlet and `FileClipboard` in `Clipboard.cs` put a file drop list (CF_HDROP) plus Explorer's "Preferred DropEffect" (move = cut) on the clipboard. This runs on its own STA thread with OleInitialize, flushed so the data stays after the thread ends.
  - Ctrl+V (`paste`, `store.pasteFiles`) asks the `clipboard` op (a renderer op) for the files. With files there, it types `Copy-PcItem` (`Move-PcItem` after a cut; the archive cmdlets for a zip panel; never `-Force`, so existing files are asked about) into the active panel's folder, with every path inline and items already there left out (`planDrop`). After a successful cut-paste it empties the clipboard (`clipboard` with `clear`), as Explorer does. Without files on the clipboard, Ctrl+V pastes text on the command line as before.
  - The integration test uses the real clipboard.
- Shift+Home/End/PgUp/PgDn (`selectHome`/`selectEnd`/`selectPageUp`/`selectPageDown`, `store.selectTo`, `lib/cursor.ts`) add the items from the cursor to the first/last item or a page away, in panels and the list popup. Shift+Up/Down still toggle one item, as in TC.
- `Select-PcItem` (`SelectItemCmdlet.cs`) sets a panel's selection from PowerShell: `gci | ? Length -gt 100MB | Select-PcItem`, `$found | Select-PcItem -Other -Add`, `Select-PcItem a.txt,b.txt`, `Select-PcItem @()` clears. It takes FileSystemInfo, zip entries, provider items (by PSChildName) and paths, plus bare names of the panel's folder. The bridge compares each item's folder, as a provider path, with the panel's folder from the selection snapshot (`Selection.Panel`). If none is there but all share one folder, the event's `dir` makes the panel go there first (shown through the provider's drive with the longest root, `HKCU:\`). The event `{t:'select', side, names, dir, add}` → `store.onSelect`/`selectNames` (case-insensitive, flashes names not found; with `dir` through `pendingSelect`, applied in `load`). `reload` skips a panel whose listing is still loading, so the prompt's reload does not cancel that `load`.
- Printable keys typed in a panel go to the terminal, and focus returns to the panel at the next prompt.
- Keys that must work while the terminal has focus are listed in `TERMINAL_KEYS`. They are intercepted in xterm's custom key handler.

## User configuration

`%APPDATA%\pwshCommander\config.json` is merged over `DEFAULT_CONFIG` (`src/shared/config.ts`); `mergeConfig` clamps values to `LIMITS` and maps the legacy `fontSize` to `terminalFontSize`. Keys and commands are no longer here (see keys.ps1 under Keyboard; `mergeConfig` drops the old fields). It holds:
- `hotlist`, `editor` (`{path}` placeholder), `editorInTerminal`, start paths and `showHidden` (default false; the Settings checkbox and Ctrl+H both save it).
- `deleteToRecycleBin` (default true, Settings → Operations): the `delete` action (F8/Del) moves to the Recycle Bin, or deletes permanently when off; `deletePermanent` (Shift+F8/Shift+Del) always does the opposite (`store.permanentDelete`). In panels and the list popup alike. Providers other than FileSystem always delete permanently.

The panels' folders, sort orders (`leftSort`/`rightSort`), views (`leftView`/`rightView`: normal or the PowerShell format view) and folder histories (`leftHistory`/`rightHistory`) are kept in `%APPDATA%\pwshCommander\session.json` (`IPC.lastPaths`/`saveLastPaths`, read and written through `parseLastPaths` in `src/shared/ipc.ts`), apart from config.json so navigating never rewrites settings. The store saves them whenever a panel's path, sort, view or history changes, once the start folders are open; the saved sorts and views apply at `init`, before the first listing. Column headers sort on click (`nextSort`: a new column ascending, the same column again reversed; folders always stay above files). At start each panel tries, quietly, its last folder, then `leftPath`/`rightPath`, then home (`openStart`).
- Fonts: `listFontFamily` / `listFontSize` / `showIcons`, `terminalFontFamily` / `terminalFontSize` / `terminalLineHeight` (`""` family = design-system font).

The Settings dialog (`Settings.tsx`, gear top right or Ctrl+,) edits the font fields and `showHidden`. Its About button, and the palette's `about` action, open `About.tsx`: version (`IPC.about`, `app.getVersion()` from package.json), author, the zemires.io link (`IPC.openUrl`, http(s) only), copyright and third-party notices. Update `NOTICES` there when a shipped dependency or font changes. It previews through `store.previewConfig` and writes only on Save (`IPC.saveConfig` patches the raw file). List row height and column widths derive from the font size in `lib/layout.ts` and reach CSS as variables set in `App.tsx`. The terminal applies font changes live via `term.options` plus a re-fit.

Command progress:
- Progress from the main session (Write-Progress, Invoke-WebRequest, Copy-Item…) is drawn by the app, bottom right (`ProgressStack.tsx`), not by the terminal.
- Cmdlets report progress straight to the host, so `Progress.Install` (`Progress.cs`) swaps a forwarding wrapper (`ProgressUI`) into the private field `InternalHostUserInterface._externalUI`. It forwards every member except `WriteProgress`.
- Records are keyed by sourceId:ActivityId, nested by ParentActivityId, coalesced to one `progress` event per 120 ms, removed on `Completed`, and all cleared at the next prompt.
- If a pwsh version changes that field, `init.ps1` warns and the terminal draws progress as before. The integration tests check that transcripts and Write-Host still work through the wrapper.

Run as administrator (`Admin.cs`, like TC's elevated helper):
- Typed requests report `denied` in the `run` reply: `MarkTyped` keeps `$Error[0]` as a marker, and `EnterReadLine` checks the newer errors for `PermissionDenied` or `UnauthorizedAccessException` (`Engine.Denied`). The store then offers "Retry as administrator" (`offerAdmin`), which types `Invoke-PcAdmin { <command> }` (`ps.adminCmd`; never offered again for a command that already is one).
- `Invoke-PcAdmin` starts the helper on first use: the same pwsh.exe via ShellExecute `runas` (UAC), hidden, `-NoProfile -NonInteractive`, importing the bridge dll and `helpers.ps1` (functions generated commands use, such as `Remove-ItemToRecycleBin`; init.ps1 loads it too) and running `AdminHost.Serve`. It stays for the session; `Stop-PcAdmin` or the "Admin" chip ends it, and it exits when this session's pipe closes.
- Pipe: created by this session with a random name, one instance, `FirstPipeInstance`; each side checks the other's process id (`GetNamedPipeClientProcessId`/`ServerProcessId`). Both ends are overlapped (`PipeOptions.Asynchronous`): on a synchronous handle a pending read on the reader thread blocks writes.
- The helper runs each command in a nested `PowerShell` (current runspace) after `Set-Location` and with the same selection variables (`Selection.Snapshot`). Output is formatted there (`Out-String -Stream`, terminal width) and arrives as text. Warnings and information (Write-Host) reach the host directly, so the script is wrapped with `3>&1 6>&1` and they are handed to `AdminHost.Warn/Info`; progress goes through the same host wrapper as the main session, redirected by `Progress.Forward`. The cmdlet writes everything back on the pipeline thread (errors keep their category, so `$?` is false); Ctrl+C sends `stop`.
- Events: `{t:'admin', running}`. `PWSHCMD_ADMIN_NOELEVATE=1` starts the helper without `runas` (integration tests).
- Not elevated: jobs (`Start-PcJob`). Prompts (Read-Host, -Confirm) fail in the helper, and its session has no profile, aliases or PSDrives of the user's.

Background jobs:
- "As job" types `Start-PcJob Copy|Move|Recycle|Delete|Pack|Unpack|Extract <paths> [dest] [-Force]` (defined in `init.ps1`). It resolves the paths up front and runs a `Start-ThreadJob`. Copy/Move/Pack/Unpack/Extract run the bridge's cmdlets there (`Copy-PcItem`, `Move-PcItem`, the archive cmdlets) with one `OverwritePolicy` shared with the job (`-Policy`, hidden), so the job asks like a foreground command, its name in the question. Recycle/Delete loop in the script and report `Write-Progress`. Copy-PcItem streams files over 32 MB, so progress follows bytes; a cancelled copy removes its partial file.
- `Jobs.cs` watches every job in the session, including ones the user starts. `init.ps1` hands it `Get-Job` at each prompt, because only the pipeline thread may run cmdlets. A timer then polls state and the last progress record while anything runs, and sends `jobs` events with the 10 newest.
- Cancel is the `jobStop` op (`Job.StopJob` off the pipeline thread), so it works while a foreground command runs. The store reloads both panels when a job finishes.

Zip archives open like folders (Enter on a `.zip`):
- Paths continue past the archive's name, as in TC: `C:\dir\backup.zip\sub\file.txt`. `ArchivePath.TrySplit` (`Archive.cs`) splits at the first existing `.zip` file, and `Lister.List/Read/DirSize` hand those paths to `Archive`, which reads them with `System.IO.Compression`. Folders may exist only implicitly, through entry names.
- On a share without a drive letter, pwsh reports locations as `Microsoft.PowerShell.Core\FileSystem::\\server\share\…`. The bridge strips that prefix (`Paths.Plain`) in listings (ListScript uses `ProviderPath`), `prompt`/`loc`/`hello` locations and `ArchivePath.TrySplit`, so the app only sees `\\server\share\…` and zips there open.
- The listing has provider `"Archive"` and `archive` (the zip file). pwsh cannot enter an archive, so `syncShell` keeps the shell in the archive's folder. The `loc` handler ignores the echo of our own cd (`samePath(e.path, shellLocation)`), or the panel would follow the shell out of the archive.
- Operations are typed commands, like everything else: binary cmdlets in `ArchiveCmdlets.cs`, exported because `init.ps1` imports the DLL as a module.
  - `Copy-`/`Move-`/`Remove-`/`Rename-`/`Invoke-PcArchiveItem` and `New-PcArchiveFolder`.
  - `Compress-PcArchive` (Alt+F5 `pack`): it adds to an existing zip (entries of the same name are asked about, like files).
  - `Expand-PcArchive` (Alt+F6 `unpack`): inside an archive, `unpack` copies the selected entries out instead.
  - The store picks them when either panel, or a typed destination (`ps.isArchivePath`), involves an archive. Their destination is always a folder; one item failing does not stop the rest.
- `ArchiveOps` opens each archive once per operation, in Update mode if it is written. ZipArchive rewrites the whole file on dispose, and buffers entries read from an archive it also writes. It refuses copying onto the same place or a folder into itself. It does not follow junctions.
- Every file-system path built from an entry name goes through `ArchivePath.SafeJoin` (Zip Slip): `..`, rooted, drive-qualified and `:stream` names are refused. A source with such an entry fails before any of it is written; the other sources still run. The media view's and `Invoke-PcArchiveItem`'s extraction use it too. Files extracted from an archive get the archive's Mark of the Web (`Zone.Identifier`, `ArchivePath.ReadMotw`/`WriteMotw`), as Explorer does.
- Shift+Enter in the pack and unpack dialogs runs them as jobs: `Start-PcJob Pack|Unpack|Extract` (Extract copies entries out of an archive). The thread job imports the bridge module and runs the same cmdlets, whose `Write-Progress` the jobs dropdown shows.
- Inside archives there are no copy/move/delete jobs or edit (F4), and delete is permanent.

Network drive (`NetworkProvider.cs`, a `NavigationCmdletProvider` named `Network`, drive `Network:` with an empty root):
- Registered by `init.ps1`'s `Import-Module` of the bridge dll (a binary module's providers load with it) and, for listings, added to the Lister pool's `InitialSessionState`. The admin helper imports the dll too.
- `Network:\` lists what Explorer's Network folder shows (Shell.Application `NameSpace('shell:::{F02C1A0D-…}')`, on its own STA thread): computers (`\\NAME`, child name = host name) are containers, other devices leaves. `Items()` blocks 15–30 s while the shell discovers (STA or MTA alike), so, as in Explorer, the list comes from the last result: in memory, and across sessions in `%LOCALAPPDATA%\pwshCommander\network.json`. A scan starts when the drive is created and again when the result is older than 30 s; one that finds something different saves it and sends `{t:'network'}`, and the store reloads panels whose provider is Network. Only with no result at all does a listing wait for the scan (up to 60 s); a scan that fails or runs over 2 min keeps the last result.
- `Network:\server` lists its shares (`NetShareEnum` level 1, cached 30 s): disk shares as containers, printers as leaves, no `$`/special shares. Any host name works, discovered or not.
- WSL: when `HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss` has a distribution, `Network:\` also lists `wsl.localhost` (after the computers), and its shares are the distributions from that key (NetShareEnum knows none). `wsl$` works the same when typed.
- `Network:\server\share\…` is `\\server\share\…`: the provider lists it with System.IO (FileInfo/DirectoryInfo), so `cd`/`gci` work in the terminal, but file operations there need the UNC path. The Lister therefore switches such paths to the FileSystem provider (`NetworkProvider.ToUnc`), so the panel shows `\\server\share\…`. A bare `\\server` lists as `Network:\server`; the parent of `\\server\share` is `Network:\server`, of that `Network:\`. Items are `NetworkItem` (Name, Type, Path, Remark), displayed through a `DefaultDisplayPropertySet`.
- In a provider other than FileSystem, pwsh takes a path starting with `\` as relative to that provider's root, so `cd \\srv\share` while on Network: lands in `PwshCommander.Bridge\Network::\srv\share` (the pool knows the provider only as `Network`). The panel's `cd` op therefore pins UNC paths to `FileSystem::` (`Paths.ForCd`), and `Paths.Plain` (loc/prompt events, `Lister.List`) turns a `Network::` path back into `Network:\…`.

Find files (Alt+F7, `FindDialog.tsx`) follows TC's General tab: name masks (`;` separates, `|` starts excludes, a mask without wildcards matches inside names), RegEx, folders (`;`) or only the selection (`$selPaths`), subfolder depth, zip archives, and text (whole word, case, RegEx, NOT containing). It types `Find-PcItem … -OutVariable found | Out-Null; Show-PcList $found -Title …` (`ps.findAndShowCmd`), so results go to `$found` only (not the terminal) and then open in the list popup. `Find-PcItem` (`FindCmdlet.cs`) enumerates with .NET, depth first so output groups by folder. FileSystem results are FileInfo/DirectoryInfo with PSPath/PSParentPath notes, so they format like Get-ChildItem and pipe into the item cmdlets. Archive entries are `PwshCommander.ArchiveEntry` objects whose FullName is the virtual path. Text search skips binary files (a NUL in the first 8 KB, except UTF-16 with a BOM), and folders never match a text search. The dialog keeps the last options for the session.

F3 on images, video and audio (`src/shared/media.ts` `mediaType`, by extension) shows a media viewer instead of text:
- The sandboxed renderer loads no `file:` URLs. Main's `pcmedia:` protocol (`src/main/media.ts`, privileged scheme, also allowed in the CSP's `img-src`/`media-src`) streams local files with HTTP range support, so video can seek.
- Plain files on disk load directly. For zip entries, and for images Chromium cannot show (HEIC/HEIF, TIFF, JXR, DDS: `decode`), the store first asks the bridge's `media` op (`Media.cs`, its own STA thread). It extracts the entry to `%TEMP%\pwshCommander\view\…` and/or decodes the first frame with WIC (WPF `BitmapDecoder`, so the user's installed codecs such as the HEIF Image Extension apply; EXIF orientation applied; longest side at most 8192) into a cached PNG under `%TEMP%\pwshCommander\decoded`.
- Images fit the window (click: actual size) on a checkerboard; video and audio use the native controls and autoplay. A format or codec Chromium cannot play shows a message instead.
- PgUp/PgDn in the viewer move to the previous/next file of the panel (`store.viewStep`; in text they scroll).

The F3 viewer highlights text files with highlight.js (`lib/highlight.ts`, core plus a chosen set of languages). `lib/languages.ts` maps the file name to a language without loading highlight.js; the viewer imports `highlight.ts` lazily, so it is a separate chunk. Texts over 1 MB stay plain, since highlighting runs on the UI thread. Colors are `.hljs-*` rules in `app.css` from the terminal's ANSI palette, with light-theme variants.

Find in the F3 text viewer (`useTextFind` in `Dialogs.tsx`, `lib/textFind.ts`): a search box top right (Ctrl+F, F7 or `/` focus it), case-insensitive, up to `FIND_LIMIT` matches. Matches are marked with the CSS Custom Highlight API (`::highlight(viewer-find)`, the current one `viewer-find-current`), so the DOM is never changed. Offsets count in the text as the `<pre>` holds it: highlight.js markup is parsed as HTML, which turns CRLF into LF. Typing jumps to the first match from the current one; Enter/Shift+Enter, F3/Shift+F3 (F3 still closes when there is no match) and the up/down buttons step, wrapping. Esc in the box clears it, a second Esc closes the viewer. Files viewed from a find's list popup start with that search's text in the box (`store.findList`: the title `ps.findListTitle` and `ps.viewerFindText`, none for RegEx or NOT containing; a `list` event with that title gets `ListPopup.find`, passed on by `viewPath`); each file, PgUp/PgDn included, starts at its first match.

List popup (`Show-PcList`, `ShowListCmdlet.cs` → event `{t:'list'}` → `state.list`, `ListPopup.tsx`):
- The cmdlet flattens its input (`Show-PcList $found` or the pipeline), maps each item like the Lister (`Lister.Map`, plus Length/LastWriteTime when the provider gave none) with a path (`p`: FileSystem path, a zip entry's virtual path, else PSPath), and formats up to 5000 items with `ListFormat.Script` **in the main runspace on the pipeline thread**: the objects may carry scriptblocks of the user's session, which must not run in the background pool. Items of another type than the first fall back to their property named like the column (zip entries among files). The list's provider is FileSystem, Archive (zip entries, alone or with files: the archive cmdlets take both), one provider's name, or ''.
- The popup is over the panels and under the dialogs (z-index 9), keeps its own focus, and maps keys through the user's keymap to `store.listAction` (cursor and selection actions, open, view, edit, copy, move, delete, shellMenu/properties), with fallbacks for TC's keys. Esc closes; Ctrl+Enter goes to the item in the active panel (`listGoTo`). Copy/move/delete reuse `transferDialog`/`removeDialog` with full paths (destination: the active panel); a successful move or delete drops the items from the list. View reuses `viewPath`, and PgUp/PgDn in the viewer step through the list. While it is open, `scheduleSelection` sends the popup's items as the active snapshot, so `$sel`/`$selPaths`/`$cur` (and generated `$selPaths` commands) are its items. `entries.itemProvider` tells zip entries (a path continuing past `.zip`) from files; a Folder column appears when items come from several folders (`listShowsFolder`).

PowerShell format view (the table button in the panel header, `panel-tools`; palette action `toggleView`; per panel, saved in session.json):
- `store.toggleView` flips `Panel.view` and re-lists. Listings of a panel in that view ask for `format: true`; the bridge (`Lister.List` → `ListFormat.Script` in the background lane) picks the first table view (`TableControl`) of the items' type names from `Get-FormatData -PowerShellVersion`, cached per type name in each pool runspace, and evaluates each column per item: properties, or the definition's scriptblocks with `$_` (`InvokeWithContext`), with `FormatString`, the row chosen by `EntrySelectedBy`. A type without a table view falls back to its default display properties, else its first five properties.
- Cells are single-line text (multi-line values, like the registry's Format-List of values, join with `; `) with `$PSStyle` ANSI codes stripped, sent as `Entry.f`; the columns (label, width in characters, alignment; undefined alignment becomes right when every cell is a number) as `Listing.format`. `layout.formatColumns` turns widths into grid tracks; width 0, or else the last column, takes the rest. `entries.formatNameColumn` finds the column for "..".
- Sorting, filtering and selection still work on the entries (names); the format headers do not sort. Archives have no format view (the normal columns show).

File icons come from the bridge's `icons` op (`Icons.cs`, `SHGetFileInfo` on a dedicated STA thread, PNG data URLs). Electron's `app.getFileIcon` gives no folder icons. `lib/icons.ts` keys them by extension, so only exe/lnk/ico-like files and read-only/system folders fetch their own icon.

Each terminal starts with one line from `init.ps1` (source: `bridge/PwshCommander.Bridge/init.ps1`; `resources/bridge` is build output): "pwshCommander <version> · by zemires · PowerShell <version>" (the app version arrives as `$env:PWSHCMD_VERSION`, `SessionOptions.appVersion`).

`%APPDATA%\pwshCommander\startup.ps1` is dot-sourced into the session after the bridge loads. Your normal `$PROFILE` loads too.

## Agent

Design: `docs/superpowers/specs/2026-12-13-agent-design.md` (phases 1–5; Copilot sign-in comes in phase 5).

- **Main** (`src/main/agent/`) owns the network and the keys.
  - `service.ts` (`AgentService`) runs one conversation, `loop.ts` (`AgentChat`): steps, cancel, reset (a generation counter, so an unwinding run never writes into a new conversation), trimming.
  - Providers: `providers/openai.ts` (OpenAI, Azure, GitHub Models, Ollama, OpenAI-compatible) and `providers/anthropic.ts`, over SSE (`sse.ts`), with `redirect: 'error'`. Endpoints must be https, or http on loopback (`checkEndpoint`).
  - Keys: `secrets.ts` → `%APPDATA%\pwshCommander\secrets.json`, encrypted with `safeStorage` (DPAPI). The renderer can only set (`agentSetSecret`, '' deletes) and ask which exist (`agentSecretStatus`).
  - System prompt (`prompt.ts`): the shipped `resources/agent/instructions.md` (extra resource `agent`), then "Available commands" (the `Capabilities` the renderer sent with `agentSetCaps`), then the user's `%APPDATA%\pwshCommander\agent.md`, then the turn's state text from the renderer (`lib/agent.ts` `agentContext`).
  - Tools: main offers `AGENT_TOOLS` (`src/shared/agentTools.ts`: `READ_TOOLS`, `PANEL_TOOLS`, `CHANGE_TOOLS`), one call at a time; each goes out as `{t:'tool'}` and waits for `agentToolResult`.
  - A renderer reload (`IPC.start`) resets the agent.
- **Config** (`src/shared/agent.ts`): `agent` (providers, provider, model, maxSteps, temperature, errorHint; `parseAgentConfig`), `agentDock` (`right` | `bottom` | `hidden`), `agentSize` (share of the terminal row).
- **IPC**: `agentSend(text, context)`, `agentCancel`, `agentReset`, `agentToolResult`, the `agentEvent` stream (`state`, `text`, `tool`, `done`), `agentModels`, `agentTest`, `agentSetSecret`, `agentSecretStatus`, `openAgentInstructions`, `agentInstructionsPath`, `agentSetCaps` (`ipcGuard.agentCaps`: three strings of at most 100 000 chars).
- **Read-only tools** run without asking (`store/agent.ts` `runAgentTool`; `lib/agentTools.ts` parses the arguments with defaults and limits, resolves relative paths against the active panel and formats results as plain text; errors go back as `Error: …`; a result from an earlier conversation or message, by `agentGen`, is dropped). The transcript's tool line gets a summary (`toolSummary`).
  - `get_context` (the turn's state text), `list_dir` (`list`, ≤ 500), `read_file` (`read`, ≤ 100 000 bytes), `dir_size` (`dirSize`), `get_help`, `find_items`.
  - `read_terminal`: the active session's xterm buffer, wrapped rows joined (`attachTerminal`'s reader, `store.terminalText`, `terminalTail`), ≤ 400 lines.
  - `get_last_error`: the active session's `lastError`.
  - Bridge ops (`AgentOps.cs`, background lane; renderer ops): `find` runs `Find-PcItem` in the pool, which has the module's cmdlets (`AgentOps.Cmdlets`), with `Select-Object -First max+1` for `more`; the pipeline is stopped after `timeoutMs` (default 100 s, under the op's 120 s), so it gives its runspace back to the listings. `help` (only names matching `^[\w-]+$`; cmdlets, functions, aliases) gives `Get-Command -Syntax` and `Get-Help -Full` text (≤ 20 000 chars; aliases resolved; functions of the user's session are not seen); `agentCaps` the syntax of the module's cmdlets plus `Start-PcJob` and `Remove-ItemToRecycleBin` (defined from init.ps1/helpers.ps1 only to format them), cached. Both run in a runspace of their own, disposed afterwards (`AgentOps.Isolated`), so modules they load never reach the listing pool; `ListScript` module-qualifies `Get-ChildItem`.
  - Capabilities: on each active `keys` event the store sends `capsFrom(cmdlets, keys.ps1 commands, ACTION_TITLES)` (`sendAgentCaps`; the cmdlets are fetched once per run); the first message waits for it (`agentWaiting`): `/clear` or Stop meanwhile drops it.
- **Panel tools** (no card): `navigate` (`load`, `cd` for the active panel) and `select_items` (one folder; the panel goes there first; `selectNames`, the result names items not found).
- **Changing tools** (`lib/agentChanges.ts`, pure and unit-tested; `store/agent.ts` `runChange`):
  - `copy_items`/`move_items`/`rename_items`/`delete_items`/`new_folder` build their command from `lib/ps.ts`: every path inline and quoted, archive cmdlets when a path goes through a zip, `Copy-Item`/`Move-Item`/`Remove-Item` for other providers, a `Start-PcJob` variant for file-system copy/move/delete.
  - Arguments with invisible or control characters (bidi overrides, zero-width, C0/C1 except a script's tab and LF) are refused; line ends become LF.
  - `run_command`'s script must pass the bridge's `checkScript` op (`AgentOps.CheckScript`): parse errors, and with PSScriptAnalyzer installed its findings (a fixed rule set, in a runspace of its own, stopped after 15 s; a check while another runs is parse-only). Errors go back to the model without a card; warnings show on it. It also returns tags from the syntax tree (aliases resolved, .NET `Delete`, cmd's `del`/`rd`, abbreviated `-Fo`/`-r`), merged with `riskTags`; the card labels them as hints.
  - The card lives on the tool's transcript entry (`AgentEntry.card`: title, script, rename rows, `riskTags`, warnings, status). The store waits on `cardWaiters` (by call id), and `state.agent.state` stays `approval` meanwhile.
  - The card never takes the keyboard. From the input, Ctrl+Enter runs the waiting card and Esc dismisses it; a typed message declines it with that text as the reason. Its buttons: Run, Edit, Run as job, Dismiss, and "Allow changes for this chat" (`agentAllowChanges`, reset by `/clear` and New).
  - An edit is checked again (`checking`; `cardChecks` voids a check that Undo edit, Dismiss or Stop overtook); parse errors keep it open with the text (`draft`).
  - A `run_command` card runs only in the session and folder it was prepared for (`session`, `where`: relative paths and `$sel`); elsewhere Run says so (`blocked`).
  - Stop bumps `agentGen` (a change still being checked never shows or runs), and Stop, `/clear` and New cancel waiting cards.
  - Run types the command into the active session (`run` op, typed). The terminal lines from a mark at the cursor (`TerminalReader.mark`, an xterm marker), read 200 ms after the reply, go back with success and `denied` (`formatRunResult`, last 8000 chars).
- **Last error**: `PSConsoleHostReadLine` passes `Get-History -Count 1` and `$LASTEXITCODE` (uncast: a non-integer counts as 0) to `Engine.EnterReadLine`, `ExitReadLine` takes `$Error[0]` as the line starts. When `$?` is false and a new history entry exists, the `prompt` event carries `lastError` (`AgentOps.LastError`: the newest error after the marker — message, type, category, FullyQualifiedErrorId, line, position, script stack, each ≤ 4000 chars — or "The command failed (exit code N)." for a native program); nothing at the first prompt or after an empty line. The store keeps it per session (`SessionInfo.lastError`, `errorAsked`).
  - `agentExplainError` (Ctrl+Shift+E, in `IN_TERMINAL` and the agent input too; `/explain`): opens the pane and sends `explainPrompt` (error and the terminal's last 40 lines); the transcript shows "Explain the last error: <message>" (`agentSend(text, shown)`).
  - With `agent.errorHint` on, the terminal shows a "✗ Ask agent" chip (`.term-error-chip`) for the active session's error, until it is used or the next prompt; nothing is sent unless it is clicked.
- **Renderer**: `store/agent.ts` (send with slash commands `/clear` `/model` `/provider` `/explain` `/help`, events → `state.agent` through `lib/agent.ts` `reduceAgent`, dock, size, model and provider choice) and `AgentPane.tsx`.
  - The pane has the terminal's font and palette (`THEME`/`FALLBACK` exported from `Terminal.tsx`) and a status line: dot, provider, model menu, state, tokens, Stop, New, dock buttons, Close.
  - The transcript renders Markdown from `lib/markdown.ts` as React elements. Code blocks are highlighted lazily, like the viewer.
  - Input: Enter sends, Up/Down recall, Esc → panels, Ctrl+C stops. Keys from `agentKeyAction` (`TERMINAL_KEYS`, and `toggleTerminal`/`toggleAgent`/`agentExplainError`/`newSession`/`settings`/`commandPalette` bindings) still dispatch.
- **Layout** (`App.tsx`): the terminal grid row is `.term-row.dock-<dock>`: Terminal, `.agent-splitter`, AgentPane. The splitter drags `agentSize`, which is saved on mouse up.
- **Focus** gains `'agent'`; Ctrl+O cycles panels → terminal → agent (`nextFocus`). Actions:
  - `toggleAgent` (Ctrl+Shift+A, in `IN_TERMINAL` too): open at the last dock, focus, or close.
  - `agentExplainError` (Ctrl+Shift+E), `agentDockRight`, `agentDockBottom`, `agentNewChat`, `agentSettings`, `editAgentInstructions`, `viewAgentInstructions`.
- **Settings** has General and Agent tabs (Ctrl+Tab; `store.settingsTab`). The Agent tab is `SettingsAgent.tsx`:
  - providers: add (no Copilot yet), remove, name, base URL, Azure deployment/api-version
  - write-only key field
  - Test: saves the providers first, because main tests the saved config. Cancel restores them.
  - provider in use, model (datalist from the test), max steps, temperature, the error hint, and the instructions buttons
  - Removing a provider (on Save), or cancelling after storing a key for a new one, deletes that key.
- Driving the built app for a check writes the real `%APPDATA%\pwshCommander` (Electron ignores an `APPDATA` override): back up config.json first.

## Design system

Use the zemires tokens in `src/renderer/src/design-system/tokens.css`. They are copied from `D:\zemires\zemires-design-authority`, so copy updates over rather than referencing that repo.

- Warm near-black canvas, with cyan `#00b6f1` as the only accent. Cyan marks the cursor, the active panel, selection and focus.
- Fonts: Stack Sans Text for the UI; the terminal defaults to Cascadia Mono (installed with Windows 11). Installed Nerd Fonts provide prompt glyphs as a fallback.
- Caskaydia Cove (`design-system/fonts/CaskaydiaCove-*.woff2`) is for local use only: it is git-ignored, not in the repository. Where a local copy exists, `terminalFontFamily: "Caskaydia Cove"` uses it at weight 300; without it the build warns that the font URL stays unresolved, which is expected.
- The terminal's ANSI theme in `Terminal.tsx` is built from the same palette.
- App icon: `resources/icon.ico` and `icon.png` (zemires mark, cyan variant), generated by `pwsh scripts/make-icon.ps1`. The window uses it, with its own AppUserModelID so the taskbar does not show Electron's icon.

## Workflow (pull requests)

- Make every change on a feature branch, never directly on `main`.
- Open a pull request to `main`. Merge it with **squash merge** by default.
- The PR is verified by the CI build: `.github/workflows/ci.yml` runs on every PR to `main` (typecheck, lint, unit and integration tests, `pnpm dist:dir`). Merge only once it is green.
- Delete the feature branch after a successful merge (remote and local).
- Releases (tags, see Commands) are cut from `main` after the PR is merged.

## Conventions

- Pin exact dependency versions (no `^` / `~`).
- `node-pty` is external in the main build and ships N-API prebuilds, so no compiler is needed.
- The bridge compiles against `System.Management.Automation` and `System.Drawing.Common` with `ExcludeAssets=runtime`, because the hosting pwsh provides both. It targets `net8.0-windows` with `UseWPF` for WIC decoding (pwsh on Windows ships WPF); WPF projects drop `System.IO` from the implicit usings, so the csproj adds it back.
- Quote PowerShell literals with `q()` (TS) or `Engine.Quote` (C#). Both also double typographic single quotes, which PowerShell treats as quotes.
