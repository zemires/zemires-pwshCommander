# Busy Terminal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An action started while a command runs in the terminal asks what to do, and always works on the files and folder it was started with.

**Architecture:** Every `run` request carries a selection snapshot, which the bridge pins until the command ends, and, when it runs late or in another tab, its folder. The page puts one gate (`whenFree`) in front of `Store.run`, the agent and plugin dialogs; it resolves to the session to run in, or null when cancelled. Waiting actions live in the page, per session.

**Tech Stack:** C# (.NET 8) bridge and PowerShell 7, Rust (Tauri 2), TypeScript and React, vitest.

**Spec:** [docs/design/specs/2026-12-31-busy-terminal-design.md](../specs/2026-12-31-busy-terminal-design.md), issue [zemires/zemires-pwshCommander#381](https://github.com/zemires/zemires-pwshCommander/issues/381)

## Global Constraints

- Never touch the main runspace from a non-pipeline thread.
- Grace period 1000 ms; stop timeout 3000 ms; the strip shows after 5000 ms.
- Button texts: `Run in new tab` (default, Enter), `Run in tab "<name>"` when another tab is idle, `Run when finished`, `Stop command and run`, `Cancel` (Esc). Stop is never the default.
- The running command's text is never written to the app's log.
- New source files start with the licence header (`pnpm headers`). No new dependencies.
- Colours only from `design-system/tokens.css`; cyan means keyboard focus, so neither the strip nor its buttons use it.
- Stop the app before `pnpm bridge`. Integration tests: `pnpm bridge`, then `pnpm exec vitest run --config vitest.int.config.ts <file>`.

## Review Focus

1. **The command ends while the question is open:** the question closes and the action runs once, never twice (Task 4).
2. **The action's folder is gone when it runs:** the action fails with a message and nothing runs in another folder (Task 1).
3. **Another dialog is open when the question is due** (the running copy asks about overwriting): the question waits its turn and neither is lost (Task 4).
4. **The waiting action's tab is closed or its shell exits:** the action is dropped with a message, and its promise settles (Task 4).
5. **The user browses on while a late action runs:** the panel stays where the user is, and the shell follows it afterwards (Task 5).

## Files

| File | Responsibility |
|---|---|
| `bridge/PwshCommander.Bridge/{Engine,Selection}.cs`, `init.ps1` | Pinned selection, folder of a request, queue order, command text in `busy` |
| `src-tauri/src/{guard,sessions}.rs` | Checks for `run` arguments, requests to a named session |
| `src/shared/{protocol,ipc}.ts`, `platform/tauri.ts` | Types and transport |
| `src/renderer/src/lib/busy.ts` (new) | Pure: labels, elapsed time, idle tab choice |
| `src/renderer/src/store/busy.ts` (new) | The gate, waiting actions, stop |
| `src/renderer/src/BusyDialog.tsx`, `BusyStrip.tsx` (new) | The question and the strip |
| `tests/int/busy.int.test.ts`, `store/busy.test.ts`, `lib/busy.test.ts` (new) | Tests |

---

### Task 1: The bridge runs an action with its own selection and folder

**Files:** Modify `Selection.cs`, `Engine.cs`, `init.ps1`, `src/shared/protocol.ts`. Test: `tests/int/busy.int.test.ts`.

**Interfaces — Produces:**
- `BridgeOps.run.args`: `{ script: string; kind: RunKind; sel?: SelectionPair; dir?: string }`; `dialogOk.args` gains `sel?` and `dir?`. `export interface SelectionPair { active: PanelSnapshot; other: PanelSnapshot }`.
- C#: `MainRequest.Sel` (`JsonElement?`, cloned) and `MainRequest.Dir` (`string`, `""` = stay); `Selection.Pin(JsonElement sel)`, `Selection.Unpin()`; `Engine.Entering(string path)`.

- [ ] **Step 1: Write the failing tests** (`useBridgeSession()`; results go through a file `out.txt` in `dir`). `sleep()` is a typed `Start-Sleep -Seconds 2` whose `busy` event has arrived; `snap(...paths)` builds a `SelectionPair` for `dir`.

```ts
it('uses the selection an action was started with', async () => {
  await sleep()
  const run = s.request('run', { kind: 'typed', script: `$selPaths | Set-Content ${q(out)}`, sel: snap(a) })
  const { active, other } = snap(b)
  s.setSelection(active, other)
  await run
  expect(read()).toBe(a)
  await s.request('run', { kind: 'typed', script: `$selPaths | Set-Content ${q(out)}` })
  expect(read()).toBe(b) // unpinned at the prompt: the live selection again
})

it('keeps a folder change that an action waits behind', async () => {
  await sleep()
  void s.request('cd', { path: sub })
  const run = s.request('run', { kind: 'typed', script: `(Get-Location).Path | Set-Content ${q(out)}` })
  void s.request('cd', { path: dir })
  await run
  expect(read()).toBe(sub)
})

it('runs in the folder of the request without a loc event', async () => {
  const locs: string[] = []
  const on = (e: BridgeEvent): void => void (e.t === 'loc' && locs.push(e.path))
  s.on('event', on)
  await s.request('run', { kind: 'typed', script: `(Get-Location).Path | Set-Content ${q(out)}`, dir: sub })
  s.off('event', on)
  expect(read()).toBe(sub)
  expect(locs).toEqual([])
})

it('runs nothing when the folder is gone', async () => {
  writeFileSync(out, 'untouched')
  await expect(s.request('run', { kind: 'typed', script: `'ran' | Set-Content ${q(out)}`, dir: join(dir, 'gone') })).rejects.toThrow(/gone/)
  expect(read()).toBe('untouched')
  expect((await s.request('run', { kind: 'typed', script: '$null = 1' }))?.success).toBe(true)
})
```

Add a silent variant of the first and third test (`kind: 'silent'`).

- [ ] **Step 2: Run them.** Expected: FAIL; the first two show the two bugs named in the issue. If either passes before the fix, stop and report it: the diagnosis is then wrong.
- [ ] **Step 3: Pin the selection.** The variables and `Snapshot()` read the pinned pair when there is one; `Update` always stores the live pair and `Panel(bool)` stays live (`Select-PcItem` compares with what the panels show). Typed: pin just before the text is inserted, unpin in `EnterReadLine`. Silent: pin and unpin around the script, in a `finally`.
- [ ] **Step 4: Enter the folder.** In `__PwshCmd_OnWake`, for a request with `Dir` other than the current location: call `Engine.Entering(path)`, which sets `_lastLocation` so that `OnLocation` sends nothing, then `Set-Location -LiteralPath … -ErrorAction Stop`, before the line is touched. On failure restore `_lastLocation`, `Reply` the exception, keep the error out of `$Error`, and go on with the next request. New variables take the `__PwshCmd_` prefix.
- [ ] **Step 5: Fix the merge in `Enqueue`.** Drop only the `cd` requests behind the last request that is not a `cd`.
- [ ] **Step 6: Run** `busy`, `session` and `commands` integration tests. Expected: PASS.
- [ ] **Step 7: Commit** `fix(bridge): run a waiting action with its own selection and folder (#381)`

### Task 2: The app checks the new fields and can address a session

**Files:** Modify `guard.rs`, `sessions.rs`, `src/shared/ipc.ts`, `platform/tauri.ts`. Test: in `guard.rs`; `platform/tauri.test.ts`.

**Interfaces — Produces:**
- `pub fn run_args(v: &Value) -> Result<Value, String>`: keeps `script` (string), `kind` (`typed` or `silent`), `sel` (both halves through `panel_snapshot`) and `dir` (string); other fields are dropped. `dialog_args` accepts `sel` and `dir` the same way and leaves them out when absent.
- `bridge_request(op, args, session: Option<u32>)`: `None` = active session; an unknown id fails with `That terminal tab was closed`.
- `PcApi.request(op, args, session?: number)`. Without a session the page sends the same payload as today.

- [ ] **Step 1: Write failing tests:** `run_args_keep_known_fields` (extra field dropped; `kind: "x"`, a numeric `dir` and a `sel` without `other` are errors); `dialog_args` with `sel` and `dir`; `request('run', args, 3)` invokes `bridge_request` with `session: 3`.
- [ ] **Step 2: Run** `cargo test --manifest-path src-tauri/Cargo.toml guard` and `pnpm exec vitest run src/renderer/src/platform`. Expected: FAIL.
- [ ] **Step 3: Implement,** applying `run_args` when `op == "run"`.
- [ ] **Step 4: Run** both again, plus clippy with `-D warnings`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(app): check run snapshots, address a session (#381)`

### Task 3: The page knows what runs, and sends snapshots

**Files:** Modify `Engine.cs` (`ExitReadLine`), `init.ps1` (`PSConsoleHostReadLine`), `protocol.ts`, `store/types.ts`, `store/core.ts`, `store/sessions.ts`. Create `lib/busy.ts`. Test: `busy.int.test.ts`, `lib/busy.test.ts`, `applog.rs`.

**Interfaces — Produces:**
- Event `{ t: 'busy'; command?: string }`: the first non-empty line, at most 200 characters.
- `SessionInfo.command: string`, `SessionInfo.busySince: number` (`Date.now()`, 0 when idle).
- `StoreCore.selectionNow(): SelectionPair`, taken out of `scheduleSelection`, which then uses it.
- `lib/busy.ts`: `commandLabel(command: string, max = 40): string` (`''` → `a command`; longer text is cut with `…`), `elapsed(ms: number): string`, `idleTab(sessions: SessionInfo[], notId: number): SessionInfo | null` (ready, not busy, nothing waiting).

- [ ] **Step 1: Write failing tests.** Integration: a typed `Start-Sleep -Milliseconds 300` gives `busy.command` equal to that text, and a two-line command gives its first line. Unit: `elapsed(4000)` = `4 s`, `elapsed(240000)` = `4 min`, `elapsed(3900000)` = `1 h 5 min`. Rust: `bridge_records` for `{"t":"busy","command":"secret"}` is empty.
- [ ] **Step 2: Run.** Expected: FAIL (the Rust test passes already and stays as a guard).
- [ ] **Step 3: Implement.** `PSConsoleHostReadLine` must still output exactly the line that `ReadLine` returned. `run` sends `sel: this.selectionNow()`, taken when it is called.
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck` and the `busy` and `session` integration tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat: tell the page which command runs (#381)`

### Task 4: The gate and the question

**Files:** Create `store/busy.ts`, `BusyDialog.tsx`, `store/busy.test.ts`. Modify `store/index.ts` (`MODULES`, `Store`), `store/core.ts` (`run`, `openDialog`), `store/types.ts`, `store/sessions.ts`, `Dialogs.tsx`, `app.css`.

**Interfaces — Produces:**

```ts
/** Where an action runs. late: it waited or changed tab, so it takes its folder along. */
export interface RunTarget { session: number; late: boolean }
export interface BusyAsk {
  session: number
  /** The action's command, shown in the question. */
  script: string
  /** false for the agent and plugin dialogs: they belong to their session. */
  tabs: boolean
  stage: 'grace' | 'ask' | 'stopping' | 'waiting'
  /** Ctrl+C did not end the command within 3 s. */
  stopFailed: boolean
  settle: (t: RunTarget | null) => void
}
export function whenFree(this: Store, script: string, o?: { session?: number; tabs?: boolean }): Promise<RunTarget | null>
export function answerBusy(this: Store, a: BusyAsk, answer: 'tab' | 'later' | 'stop' | 'cancel'): void
export function dropWaiting(this: Store, session: number): void
```

- `StoreCore.busyAsks: BusyAsk[]`; `SessionInfo.waiting: number` (stage `waiting`); dialog `{ kind: 'busy'; title: 'Terminal busy'; ask: BusyAsk }`.
- `run` options gain `queue?: boolean`: skips the gate (housekeeping).
- `newSession` returns `Promise<number | null>`; `switchSession` gains `opts?: { keepPanel?: boolean }`.

- [ ] **Step 1: Write failing tests** (fake timers and a stubbed `window.pc`, as in `goto.test.ts`; `prompt()` and `busy()` feed `onEvent`):
  - idle: `run` sends its request synchronously, without `dir`
  - busy, prompt after 500 ms: no dialog, one request
  - busy for 1000 ms: dialog `busy` with the script; no request
  - `later`: dialog closed, `waiting` is 1; two waiting actions run in order, one per prompt
  - `stop`: `ptyWrite(1, '\x03')`; on the prompt it runs before the waiting ones; without a prompt after 3000 ms the dialog is back with `stopFailed`
  - `cancel`: `run` resolves false, no request
  - `tab` with an idle session 2: request goes to session 2 with `dir` and `sel`, `activeSession` is 2, the panel's path is unchanged; without an idle one `newSession` is called and its id used; when that fails, the question returns
  - the prompt arrives while the question is open: it closes, exactly one request
  - an `overwrite` dialog is open when the grace period ends: it stays, the question follows it
  - the session is removed with an action waiting: flash `1 waiting action was dropped: its terminal tab was closed`, `run` resolves false
  - `{ queue: true }` never asks
  - the selection changes between `run` and `later`: the request carries the first one
- [ ] **Step 2: Run** `pnpm exec vitest run src/renderer/src/store/busy.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the gate.** `run` keeps its synchronous path when the session is idle. It takes `sel` and `dir = this.shellLocation` when called, because relative names refer to that folder, and sends `dir` only when `late`. On a `prompt` event: settle an ask in stage `grace`, `ask` or `stopping` first, else the oldest `waiting` one; one per prompt. `openDialog(null)` shows the next `ask` after the overwrite questions. Focus: a late run in the same tab does not move it; a run in another tab returns it to the panel at the prompt.
- [ ] **Step 4: Build `BusyDialog`** like `Confirm`: message `"<label>" has been running for <elapsed>.`, the script in `dialog-detail`, the four buttons with accelerators, Enter on the first. `stopFailed` adds: `The command did not stop. It may be asking something in the terminal.` With `tabs: false` the first button is left out and `Run when finished` is the default.
- [ ] **Step 5: Mark housekeeping** with `queue: true`: `reloadKeys`, `CLEAR_JOBS` and the keys problem warning in `sessions.ts`, and `echoIndex` in `goto.ts`.
- [ ] **Step 6: Run** `pnpm test`, `pnpm typecheck`, `pnpm lint`. Expected: PASS.
- [ ] **Step 7: Commit** `feat: ask what an action should do while the terminal is busy (#381)`

### Task 5: Folder return, index, dialogs and the agent

**Files:** Modify `store/busy.ts`, `store/sessions.ts`, `store/goto.ts`, `store/operations.ts` (paste), `store/forms.ts`, `store/agent.ts`. Test: `store/busy.test.ts`, `store/goto.test.ts`.

**Interfaces — Consumes:** `whenFree`, `RunTarget`, `selectionNow`. **Produces:** `StoreCore.runFirst: string`, a command the next `run` sends before its own, to the same session.

- [ ] **Step 1: Write failing tests:**
  - late run in the active session, then a prompt at the action's folder: `cd` to the active panel's *current* folder, also when the user browsed on meanwhile; the panel's path never changes
  - the same in an inactive session: `cd` back to where that session was
  - the command itself changed folder (the prompt is elsewhere): no `cd` back
  - a late silent run: the return happens on its reply, since it gives no prompt
  - `releaseIndex` while busy: one question, showing the action's command; afterwards `Stop-PcFileIndex` and then the action; on cancel `gotoRoot` is unchanged and nothing is sent
  - `formOk` with its session busy: the question without a tab button; cancel sends `dialogClose`
  - an agent command with the terminal busy: no tab button; cancel gives the agent the "user declined" reply
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** While busy, `releaseIndex` sets `runFirst`, calls `then()` synchronously and clears it; `gotoRoot` is emptied only when the action is sent. Paste must call `run` inside `releaseIndex`'s callback instead of after an `await`. The agent takes its terminal `mark()` after the gate, so its output is its own.
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: dialogs, agent and index commands respect a busy terminal (#381)`

### Task 6: The running strip

**Files:** Create `BusyStrip.tsx`. Modify `Terminal.tsx`, `lib/busy.ts`, `store/busy.ts`, `store/types.ts`, `app.css`. Test: `lib/busy.test.ts`, `store/busy.test.ts`.

**Interfaces — Produces:** `SessionInfo.fullScreen: boolean`, set from xterm's `buffer.onBufferChange` (alternate buffer); `stripShown(s: SessionInfo, now: number): boolean`; `stopCommand(this: Store, session: number): void`.

- [ ] **Step 1: Write failing tests** for `stripShown`: false when idle, at 4999 ms, with progress bars, and when full screen; true at 5000 ms; true whenever `waiting > 0`. For `stopCommand`: writes `\x03` to that session, and only when it is busy.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `<command> · <elapsed> · [New tab] [Stop]` and `<n> waiting [×]` (`dropWaiting`), placed like `.term-error-chip`, including its `beside-*` offsets. The elapsed time ticks once a second, only while the strip shows. Buttons keep the terminal's focus (`onMouseDown` prevented).
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck`, `pnpm lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: show the running command on the terminal (#381)`

### Task 7: Documentation and the whole thing

**Files:** Modify `docs/architecture/{sessions,operations,keyboard}.md`, `docs/plugins.md`, `CLAUDE.md` (main lane, selection, store modules).

- [ ] **Step 1: Document** the gate and what skips it, `run`'s `sel` and `dir`, the pinned selection (for plugin authors: `$selPaths` stays the same for the whole command), and the strip.
- [ ] **Step 2: Run everything:** `pnpm typecheck`, `pnpm lint`, `pnpm lint:ps`, `pnpm test`, `pnpm test:int`, the Rust tests and clippy. Expected: all pass.
- [ ] **Step 3: Try it in `pnpm dev`** in a temporary folder with copies of files, after backing up `%APPDATA%\pwshCommander\config.json` (the dev app writes the real one). For each of `ping -t localhost`, `npm run dev`, `ssh` and `vim`: F5 with one and with five items, each answer once, browsing on before a waiting action runs, closing the tab with an action waiting.
- [ ] **Step 4: Commit** `docs: busy terminal (#381)`
