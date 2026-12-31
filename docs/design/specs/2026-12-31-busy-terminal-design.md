# Busy terminal: ask what an action should do

Status: approved 2026-12-31. Issue: [zemires/zemires-pwshCommander#381](https://github.com/zemires/zemires-pwshCommander/issues/381).

## Why

Every action runs as a command in the terminal's PowerShell session. While a command runs there (a dev server, a log,
`ssh`), actions are queued in the bridge without a word and without a time limit, and run when the prompt returns. The
app looks frozen, and an action pressed minutes ago can run by surprise.

## Goals

- The user sees that the terminal is busy, with what, and for how long.
- An action started meanwhile asks what to do. Nothing waits without the user knowing.
- An action that runs late works on the files and folder it was started with.

Non-goals: moving a running command to the background (PowerShell cannot), remembering an answer, a key that starts the
typed command in its own tab (a possible next step), turning any command into a background job.

Must not happen: a question for every short command; a late delete hitting other files; an action run twice.

## Approaches

| Approach | Trade-off |
|---|---|
| **Ask each time (chosen by the user)** | Clear and safe; one more key press |
| Use a second terminal automatically | Smoothest, but that session lacks the first one's variables, functions and logins |
| Show the queue only | Smallest change; no help when the command never ends |

## Behaviour

### The question

```
Terminal busy
"npm run dev" has been running for 4 min.

  Copy-PcItem -LiteralPath 'a.txt' -Destination 'D:\backup'

[Run in new tab]  [Run when finished]  [Stop command and run]  [Cancel]
```

- It comes after the action's own dialog (copy target, delete confirmation), when the command is ready to run.
- **Grace period:** if the running command ends within 1 second, the action just runs and nothing is asked.
- **Run in new tab** (default, Enter): opens a tab in the action's folder, types the command there and switches to it,
  so later actions work without a question. If another tab is idle, the button is **Run in tab "name"** and uses that.
- **Run when finished:** the action waits and is shown as waiting (below). Several run in the order they were started.
- **Stop command and run:** sends Ctrl+C. If the prompt is not back in 3 seconds, the question returns and says the
  command did not stop (batch files, for example, ask "Terminate batch job?"). Never the default button.
- **Cancel** (Esc): nothing runs; the selection stays.
- If the command ends while the question is open, the question closes and the action runs.

### The running strip

A small strip at the top right of the terminal, after 5 seconds: `npm run dev · 4 min · [New tab] [Stop]`, plus
`2 waiting [×]` when actions wait; × drops them. Hidden while a full-screen program (vim, less) runs, unless actions
wait, and while the command shows its own progress bar.

### What asks

- Asks: panel, list popup, viewer and toolbar actions, the user's and plugins' key bindings (also silent ones), and OK
  in a plugin's dialog.
- Agent commands and OK in a plugin dialog ask too, without "Run in new tab": both belong to their own session. Cancel
  tells the agent that the user declined.
- Does not ask: browsing (panel listings use the background lane) and the app's own housekeeping (following the panel's
  folder, reloading keys, the Go to file index). Those stay queued as today.

### The right files

- Each action carries the selection variables and folder from the moment it was started. `$sel`, `$selPaths`, `$cur`,
  `$target` and the others read that snapshot until the command ends, also when nothing was busy.
- The command runs in the action's folder. Afterwards the session returns to the active panel's folder, and the panels
  do not jump.
- Today a folder change that waits in the queue is dropped when a newer one arrives, even with an action between them,
  so that action can run in the wrong folder. Only folder changes with no action between them may be merged.

Found by reading the code (`pathsArg` in `lib/ps.ts`, `Enqueue` in `Engine.cs`), not reproduced yet: the first step is a
failing integration test for each case.

## How it is built

- **Page:** one gate in front of `Store.run`, with a new dialog kind; `dialogOk` and the agent's direct `run` request
  pass through it too. Waiting actions are held in the page per session, not in the bridge, so they can be shown and
  dropped (Go to file already holds its commands this way, `gotoHeld`).
- **Bridge:** the `busy` event gains the command's text; a `run` request gains the selection snapshot and folder.
- **App (Rust):** `guard.rs` checks the new `run` fields as it checks selection snapshots. The command text is never
  written to the log.
- A closed or exited session drops its waiting actions and says so.

## Tests

- Unit: the gate (idle, grace period, each answer, order, session closed), what asks and what does not, strip text.
- Integration (real pwsh): late action with a changed selection, and with a changed folder; `busy` carries the command;
  Ctrl+C and then run; an action in a new tab with its own selection.
- By hand in the app: `ping -t localhost`, `npm run dev`, `ssh`, `vim`.

Docs to update: `docs/architecture/sessions.md`, `operations.md` and `keyboard.md`; `docs/plugins.md` for the selection
variables.

## Left to the builder

Exact wording and styling within the design system, accelerator keys, how the new tab receives its snapshot, and how
the folder is restored without moving a panel.
