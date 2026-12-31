# The app's log

What the app writes to find errors with, where, for how long, and what it never writes.

Part of the developer reference split out of [CLAUDE.md](../../CLAUDE.md); keep it current when the code changes.

- Files (`src-tauri/src/applog.rs`): `%LOCALAPPDATA%\pwshCommander\logs\app-YYYY-MM-DD.log`, one a day, JSON lines (`ts`, `level`, `event`, then the event's fields). Times and the days of the file names are **UTC**. Nothing is sent anywhere.
- Retention: 30 days, today included (`RETENTION_DAYS`), by the date in the file name; checked at start (also at level `off`), at each new day and every hour. Other files in the folder are left alone.
- Size: 10 MB a day; the last 1 MB is for errors only. A full file says `log_full` once.
- Level: `logLevel` in config.json, `info` by default (Settings → General → Log). Each level includes the ones before it. A change in Settings applies at once; one made in the file, at the next start.
- Writing: a thread fed by a bounded queue (4096 records). A full queue drops records and logs `log_dropped` with their count; it never makes the app wait. Panics are written by the panic hook itself, since a release build aborts after it. `flush` (at most 500 ms) runs at exit and before an update installs. Several copies of the app append to the same file.

## Never logged, at any level

Terminal input and output, commands, scripts and history; file contents, the clipboard, selections and search text; paths, file, user, computer and domain names; API keys, tokens, licence keys and sign-in codes; the agent's prompts and answers; URLs, and storage accounts, buckets and containers.

The code enforces it, not care at each call:

- An event's name and field names are `&'static str`. A value is a `Val`, which can be made only from numbers, booleans, text in the source, and the checked forms `ident`, `error_type`, `version`, `known`, `variant` and `code`; what does not fit is logged as `other`. **Do not add a constructor for free text.**
- Error messages quote paths and commands, so an error is its type and code: `UnauthorizedAccessException`, `0x80070005`. The bridge sends `errorType` and `errorCode` with a failed reply (`Engine.Reply(id, ex)`) and with its own errors (`Engine.SendLog(area, …)`; a new area goes in `AREAS`). The message still goes to the page, which shows it.
- The page reports through `window.pc.logEvent` (`log_event`); `page_record` rebuilds the record from the fields it knows. `lib/logEvents.ts` sends an error's type and its stack places in our own bundle, never the message.
- User plugins are counted, not named; shipped ones are named.
- Tests plant paths, keys and commands in every input and check the lines (`applog.rs`), and in a real session at level `debug` (`src-tauri/tests/applog.rs`, needs pwsh: `--include-ignored`).

## Events

| Level | Event | Fields | When |
|---|---|---|---|
| error | `panic` | `file`, `line` | The app crashed; the source file's name only |
| error | `webview2_missing` | `code` | The WebView2 Runtime was not found at start (`webview2.rs`); the app showed a message and ended |
| error | `page_error` | `window`, `kind`, `error`, `frames` | An uncaught error or rejection in the page (at most 50 per page) |
| error | `session_start_failed` | `session`, `stage` (`pipe`, `conpty`, `pwsh`), `code` | A session did not start |
| error, info | `pwsh_exit` | `session`, `code`, `ready` | pwsh ended by itself; info when it was ready and gave code 0 (`exit` at the prompt) |
| error, warn | `bridge_error` | `session`, `area`, `error`, `code` | An error of the bridge outside a request, the administrator helper's start and end and the refresh of the agent skill (area `skill`) included |
| error | `file_unreadable` | `file`, `error`, `code` or `line`, `column` | config.json or session.json, once until it can be read again |
| error | `file_not_saved` | `file`, `error`, `code` | config.json, session.json or keys.ps1 |
| error, warn | `update_failed` | `step` (`check`, `download`, `install`), `error` | A failed check is a warning (offline); the signature is checked in `download` |
| warn | `request_failed` | `session`, `op`, `id`, `ms`, `reason` (`bridge`, `timeout`, `disconnected`), `error`, `code` | A bridge request failed; one that was cancelled or whose tab was closed is a debug `request` |
| warn | `bridge_disconnected` | `session`, `pending` | The pipe closed while the session runs |
| warn | `pipe_refused`, `pipe_bad_message` | `session`, `hello` / `bytes` | A connection that is not our pwsh; a line that is no JSON |
| warn | `request_refused` | `command` | `guard.rs` or a list of allowed ops refused what the page sent |
| warn | `load_error` | `session`, `source` (`user-keys`, `default-keys`, `plugin`, `user-plugin`, `other`), `plugin`, `line`, `error` | An error in keys.ps1 or a plugin; `error` is `definition` for a mistake the commands found themselves |
| warn | `agent_http_failed` | `provider` (its kind), `error`, `status` | A request to a model failed |
| warn | `copilot_failed` | `command`, `error` | GitHub Copilot: a turn, sign-in, the models or the runtime's installation |
| warn | `drop_failed`, `drag_failed`, `media_failed`, `viewer_failed`, `startup_failed` | `step`, `code`, `status`, `error` | |
| error, warn | `search_failed` | `step` (`start`, `query`, `history`), `error`, `code` | Go to file: the search helper did not start, or ended or failed on a query; `history`: the list of opened files could not be written or cleared |
| warn | `log_full`, `log_dropped` | `count` | |
| info | `app_start`, `app_exit` | `version`, `windows`, `webview2` | |
| info | `session_open`, `session_ready`, `session_closed` | `session`, `ms`, `pwsh` | `ms`: from the start to the bridge's hello |
| info | `plugins` | `session`, `shipped`, `user`, `userSkipped` | Loaded plugins, again after a reload |
| info | `update_found`, `update_downloaded`, `update_install` | `version` | |
| info | `search_open`, `search_ready`, `search_close` | `names`, `files`, `ms`, `why` (`idle`, `other-root`, `stopped`, `exit`) | Go to file's index; `names`: file names only (a cloud folder); `ms`: until the index was complete |
| info | `log_level` | `to` | Changed in Settings |
| debug | `request` | `session`, `op`, `id`, `ms`, `ok`, `items` (a listing's) | Every bridge request |
| debug | `action` | `id` | A UI action of ours (`ACTION_TITLES`); a user's command is not logged |
| debug | `session_active`, `bridge_reconnected` | `session` | |
| debug | `agent_turn` | `ms`, `steps`, `input`, `output`, `ok` | Tokens of the turn's last answer |

## The administrator helper

The elevated helper has no window and may fail before it reaches the session, so it keeps its own log (`AdminLog` in `Admin.cs`): `%TEMP%\pwshCommander\admin-helper-YYYY-MM-DD.log`, by the same rules: exception types and codes, and the names of our own methods. The helper deletes files past 30 days when it writes, the app at the times above, together with the `admin-helper.log` of earlier versions once that has not changed for 30 days. At level `off` it writes nothing (`PWSHCMD_LOG`, set when the session starts).
