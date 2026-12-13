# Agent Phase 3 (read-only tools, error help) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** The agent can look before it answers. Read-only tools run without asking: context, folder listings, file heads, find, folder size, the terminal's text, the last error, and command help. The system prompt lists the live pwshCommander commands. A failed command offers "Ask agent" (chip, `/explain`, Ctrl+Shift+E).

**Architecture:**
- **Tool definitions** are shared (`src/shared/agentTools.ts`, `READ_TOOLS`). Main offers them to the model.
- **The renderer runs them** (`lib/agentTools.ts`: argument parsing and result text, pure and unit-tested; `store/agent.ts` `runTool`) through existing ops and three new bridge ops in the background lane: `find`, `help`, `agentCaps`.
- **The last error:** the bridge reads it on the pipeline thread at the prompt (`Engine.EnterReadLine`) and sends it with the `prompt` event.
- **Capabilities:** the renderer composes them (bridge `agentCaps` cmdlet syntax, keys.ps1 commands, `ACTION_TITLES`) and hands them to main once (`agentSetCaps`). Main puts them in the system prompt.

**Spec:** `docs/superpowers/specs/2026-12-13-agent-design.md` (Tools, Agent system configuration layer 2, Agent pane: error indicator, `/explain`).

## Global Constraints

- **Lanes:**
  - `find`, `help` and `agentCaps` run in the background lane (Lister pool) and never touch the main runspace.
  - `lastError` is read only on the pipeline thread (`EnterReadLine` is called from `PSConsoleHostReadLine`).
- **Allowed ops:** new renderer ops are added to `RENDERER_OPS`. Timeouts: `find` 120 s, `agentCaps` 60 s, `help` default (30 s).
- **Size bounds:**
  - list_dir at most 500 entries
  - read_file at most 100 000 bytes (default 20 000)
  - find at most 1000 results (default 200)
  - read_terminal at most 400 lines (default 100)
  - help text at most 20 000 chars
  - each lastError field at most 4 000 chars
  - capabilities blocks at most 100 000 chars (IPC parser)
- **Privacy:** nothing is sent to a model unless the user asks (a send, `/explain`, the chip, Ctrl+Shift+E). The chip only shows locally.
- **Keys:** `agentExplainError` Ctrl+Shift+E goes into `ACTION_TITLES`, `DEFAULT_KEYS` and `resources/keys.ps1` together, and into `IN_TERMINAL`.
- **Results are data:** tool output reaches the model as plain text. Errors are `Error: <message>`, never thrown into the loop.

## Review Focus

- **Malformed arguments from the model** (wrong types, missing path, negative or huge limits, non-JSON): a clear `Error:` result, no crash, limits clamped. Test: `parseToolArgs` cases.
- **A failed command with errors newer than the marker vs. old errors in `$Error`:** only errors of the last command count. An empty Enter, or a successful command, reports none. Integration test: "reports the last error with the prompt".
- **The chip:** it shows only for the active session and only with `errorHint` on. It goes away at the next successful prompt, and clicking it sends once. Test: `explainPrompt` builds the message; the store logic is checked in the app.
- **A tool call answered after a reset or cancel** never resolves a newer run's call. Main ignores unknown call ids (existing `pending` map); the renderer skips results whose generation changed. Test: `isCurrentRun`, or the loop's existing reset test.
- **Terminal text:** wrapped lines join and trailing blanks are trimmed, so the tail is the visible end. Test: `terminalTail`.

---

### Task 1: Bridge ops and lastError

**Files:** `bridge/PwshCommander.Bridge/Lister.cs`, `Engine.cs`, `init.ps1`; new `AgentOps.cs`; `src/shared/protocol.ts`; `src/main/session.ts` (timeouts); `src/main/ipcGuard.ts` (`RENDERER_OPS`); `src/main/session.int.test.ts`.

**Interfaces (produces):**
```ts
// protocol.ts BridgeOps
find: { args: { paths: string[]; names?: string[]; exclude?: string[]; regex?: boolean; depth?: number; text?: string; textRegex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; notContaining?: boolean; archives?: boolean; files?: boolean; dirs?: boolean; max?: number }
        reply: { items: FindHit[]; more: boolean } }   // FindHit { p: string; d: boolean; s: number; m: number }
help: { args: { name: string }; reply: { name: string; kind: string; text: string } }
agentCaps: { args: Record<string, never>; reply: { cmdlets: string } }
// prompt event
{ t: 'prompt'; location: string; success: boolean; lastError?: LastError | null }
export interface LastError { message: string; type: string; category: string; id: string; line: string; position: string; stack: string }
```
- **C#:**
  - The pool `InitialSessionState` gets every bridge cmdlet (reflection over `CmdletAttribute` in the assembly, `SessionStateCmdletEntry`). `Find-PcItem` and `Get-Command -Syntax` then work there.
  - `AgentOps.Find(args)` runs `Find-PcItem` with a splat, then `Select-Object -First (max+1)`, maps to `FindHit`, and sets `more` when it got more than max.
  - `AgentOps.Help(name)`: `Get-Command` (first match), kind, then the syntax plus `Get-Help -Full | Out-String -Width 120`, truncated to 20 000.
  - `AgentOps.Caps()`: each `*-Pc*` cmdlet's syntax, cached.
  - `Engine.ExitReadLine(object? newestError)` keeps a run marker. `EnterReadLine` computes `LastError` from errors newer than it (newest first; the first one, when `!success` or a newer error exists). init.ps1 passes `$global:Error[0]` to `ExitReadLine`.

- [ ] Write the integration tests in `session.int.test.ts`, then build and watch them fail:
  - "find op finds files by name and text, and reports more": creates 3 files; `max: 1` gives 1 item and `more: true`; `text` filters
  - "help op returns syntax and help for Get-ChildItem and Find-PcItem"
  - "agentCaps lists Copy-PcItem syntax"
  - "reports the last error with the prompt": `Get-Item C:\nope-xyz` → `lastError.message` matches /nope-xyz/; then `'ok'` → `lastError` null
- [ ] Implement, then `pnpm test:int -t "find op|help op|agentCaps|last error"` → pass. Run the whole integration suite.
- [ ] Commit `feat(agent): bridge find, help and agentCaps ops; last error with the prompt`.

### Task 2: Tool definitions, argument parsing, result text (pure)

**Files:** create `src/shared/agentTools.ts`, `src/renderer/src/lib/agentTools.ts`, `src/renderer/src/lib/agentTools.test.ts`; modify `lib/agent.ts` (+ test) for `explainPrompt`, `terminalTail` and `toolSummary`.

**Interfaces (produces):**
```ts
// shared/agentTools.ts
export const READ_TOOLS: ToolSpec[]  // get_context, list_dir, read_file, find_items, dir_size, read_terminal, get_last_error, get_help (changes: false)
// lib/agentTools.ts
export type ToolArgs = { name: 'get_context' } | { name: 'list_dir'; path: string; max: number } | { name: 'read_file'; path: string; maxBytes: number }
  | { name: 'find_items'; args: BridgeOps['find']['args'] } | { name: 'dir_size'; path: string } | { name: 'read_terminal'; lines: number }
  | { name: 'get_last_error' } | { name: 'get_help'; command: string }
export function parseToolArgs(name: string, json: string): ToolArgs           // throws Error with a message for the model
export function formatListing(l: Listing, max: number): string                 // "C:\x [FileSystem] 3 items\nd  sub\nf  a.txt  12 B  2026-12-13 10:00" …, "… and N more"
export function formatFileHead(h: FileHead): string                            // binary → "Binary file, N bytes"; truncated note
export function formatFind(r: BridgeOps['find']['reply']): string
export function formatLastError(e: LastError | null | undefined): string       // "No failed command since …" when none
// lib/agent.ts
export function terminalTail(lines: string[], n: number): string                // trims trailing blank lines, last n
export function explainPrompt(e: LastError, tail: string): string
export function toolSummary(v: AgentView, callId: string, summary: string): AgentView  // appends " (summary)" to that tool entry
```
`AgentEntry` gets an optional `callId`, which `reduceAgent` sets on tool entries.

- [ ] Write the tests:
  - **parseToolArgs:**
    - defaults and clamps: list_dir max default 200, clamped to 500; read_file maxBytes default 20 000, clamped to 100 000; read_terminal lines default 100, clamped to 400; find max default 200, clamped to 1000
    - a missing path throws `path is required`
    - non-JSON throws `Arguments are not valid JSON`
    - an unknown tool throws `Unknown tool`
    - find maps `names`/`text`
  - **formatListing:** folders first and a "more" line
  - **formatFileHead:** binary and truncated
  - **formatFind:** an empty result
  - **formatLastError:** with fields, and with none
  - **terminalTail**
  - **explainPrompt:** contains message, line and tail
  - **toolSummary**
- [ ] Watch them fail, implement, watch them pass. Commit `feat(agent): read-only tool definitions and formatting`.

### Task 3: Wiring: main, capabilities, the renderer runs tools

**Files:** `src/main/index.ts` (tools: `READ_TOOLS`; `agentSetCaps` stored, `capabilities()` returns it), `src/shared/ipc.ts` + preload (`agentSetCaps(caps: Capabilities)` send), `ipcGuard.ts` (`agentCaps` parser: three bounded strings), move `Capabilities` to `src/shared/agent.ts` (prompt.ts imports it), `store/agent.ts` (runTool, caps), `store/sessions.ts` (lastError per session), `store/types.ts` (`SessionInfo.lastError`), `Terminal.tsx` (registers a buffer reader per session: `store.terminalText(id, n)`), `resources/agent/instructions.md` (a short "Tools" section).

- `onAgentEvent` for `tool` calls `runTool(call)`:
  - parse the arguments, run, format, then `agentToolResult(id, text)` and `toolSummary`
  - errors become `Error: …`
  - the result is skipped when `agentGen` changed: reset, or a new run
- **Capabilities:** before the first send of an app run, and after every `keys` event, the store fetches `agentCaps` (once per run) and sends `agentSetCaps({ cmdlets, commands, actions })`:
  - `commands`: `name — title` per keys.ps1 command
  - `actions`: `id — title`
  - A failure is ignored: the prompt then has no caps section.
- [ ] Test the ipcGuard parser `agentCaps`: valid input passes; a too long or non-string field is rejected. Test first.
- [ ] Implement, then `pnpm typecheck && pnpm lint && pnpm test`. Commit `feat(agent): run read-only tools in the renderer; live capabilities in the prompt`.

### Task 4: /explain, error chip, Ctrl+Shift+E

**Files:** `store/agent.ts` (`agentExplainError()`: opens the pane, sends `explainPrompt(lastError, terminalTail(…, 40))`, else a note "No failed command to explain."; `/explain` calls it), `store/actions.ts` (+ `ACTION_TITLES`), `lib/keys.ts`, `resources/keys.ps1`, `Terminal.tsx` (`IN_TERMINAL`; chip `.term-error-chip` "✗ Ask agent" top right of the terminal host when the active session has `lastError` and `config.agent.errorHint`; click → `agentExplainError`; it hides once used, until the next error), `lib/agent.ts` `AGENT_HELP` (+ `/explain`), `app.css`.

- [ ] Run `pnpm test:int -t "keys"` (keys.ps1 = `DEFAULT_KEYS`) after adding `Set-PcKey Ctrl+Shift+E agentExplainError`.
- [ ] Commit `feat(agent): explain the last error (chip, /explain, Ctrl+Shift+E)`.

### Task 5: Docs, verification, review, PR

- [ ] CLAUDE.md Agent section: tools, ops, lastError, chip, caps.
- [ ] Back up the real config.json and session.json, then drive the built app over CDP against a mock that calls tools:
  - the mock answers the first request with a `list_dir` call, then text that quotes the tool result
  - check that the tool line and its summary appear
  - run a failing command: the chip shows, and clicking it sends the explain prompt
  - restore the config
- [ ] `pnpm typecheck && pnpm lint && pnpm test && pnpm test:int`. Run the final review, fix Important findings, then the PR.
