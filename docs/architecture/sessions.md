# Terminal sessions

Several pwsh sessions (terminal tabs): the app side, the store, switching and the tab bar; the startup line and startup.ps1.

Part of the developer reference split out of [CLAUDE.md](../../CLAUDE.md); keep it current when the code changes.

Several sessions (terminal tabs):
- The app (`sessions.rs`) keeps the window's `PwshSession`s by id plus the active id. `start` (once per page load; it disposes any old sessions) creates session 1 in home; `sessionNew(cols, rows, cwd)` adds one (cwd if it is an existing folder, else home); `sessionClose`, `sessionActivate`. PTY output and bridge events carry the session id (`{id, data}`, `{id, e}`), `ptyWrite`/`ptyResize` take it. `request`, `setSelection`, `icons` and `shellMenu` go to the **active** session. Window close and the updater dispose all of them.
- Store: `sessions: SessionInfo[]` and `activeSession`; the top-level `ready`/`busy`/`psVersion`/`admin`/`jobs`/`progress` mirror the active session (`updateSession`). `shellLocation` is a per-session map behind a getter. Events from any session update its record and reload the panels on `prompt`; only the active one's `loc` moves a panel, and only its `keys` count. Only the first `hello` opens the start folders; a later session's `hello` runs `syncShell` (it starts in the active panel's folder when that is on disk).
- `switchSession`: the active panel goes to the session's location (`cd: false`), the other panel stays, and the selection is pushed to that session. `closeSession` asks first while a command runs; the last session cannot be closed; a session whose pwsh exits (`exit` typed) drops its tab. Palette actions `newSession` (Ctrl+N), `closeSession`, `nextSession`, `prevSession`.
- UI (`Terminal.tsx`): one xterm per session, stacked in `.terminal-host` (inactive ones `visibility: hidden`, so they keep fitting and keep scrollback). Output goes through `store.attachTerminal` (buffered until the xterm exists). With one session a small "+" floats top right; with more, a 22px tab bar shows each location (`lib/sessions.ts` `sessionLabel`, `~` for home, ellipsis at the start, max 160px), a busy dot, × (middle click closes too) and the "+".

Each terminal starts with one line from `init.ps1` (source: `bridge/PwshCommander.Bridge/init.ps1`; `resources/bridge` is build output): "pwshCommander <version> · by zemires · PowerShell <version>" (the app version arrives as `$env:PWSHCMD_VERSION`, `SessionOptions.appVersion`).

`%APPDATA%\pwshCommander\startup.ps1` is dot-sourced into the session after the bridge loads. Your normal `$PROFILE` loads too.
