# Agent Phase 4 (changing tools, confirmation cards) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** The agent can change things, but only through a card the user approves:
- **What it can do:** copy, move, rename, delete, create folders and run commands. Each change shows its exact PowerShell on a card: Run, Edit, Run as job, Dismiss, plus "Allow changes for this chat".
- **How it runs:** commands are typed into the active session. The command's terminal output goes back to the model.
- **Without a card:** selecting items and moving a panel to a folder.

**Architecture:**
- **Pure parts** (`lib/agentChanges.ts`, unit-tested):
  - checking the arguments of the changing tools
  - building the command from `lib/ps.ts` builders: archive cmdlets when a path goes through a zip; `Copy-Item`/`Move-Item` for paths of other providers
  - the job variant
  - risk tags
  - formatting the run result
- **Bridge op `checkScript`** (`AgentOps.cs`):
  - parses with the PowerShell parser, in C# and without a runspace
  - when PSScriptAnalyzer is installed, also runs `Invoke-ScriptAnalyzer` in one dedicated analyzer runspace (never the listing pool), with an inline settings hashtable
- **Cards:** an `AgentEntry` of kind `'card'` carries the card's data and status. `store/agent.ts` waits for the user's decision through a resolver map keyed by call id.
- **Output capture:** a terminal marker (`term.registerMarker`) at the prompt line before the command is typed; after the `run` reply (plus a short settle delay) the lines from the marker on are read.

**Spec:** `docs/superpowers/specs/2026-12-13-agent-design.md` (Tools: Changing; Command check; Card actions).

## Global Constraints

- **Changes always ask:** nothing changes without a card, unless "Allow changes for this chat" is on. That flag is off by default and resets with `/clear`, New conversation and a renderer reload. `select_items` and `navigate` need no card.
- **The model can't break a command:** generated commands quote every path with `q()`, inlined (`pathsArg(…, Infinity)`), never `$selPaths`. `run_command` scripts are as written by the model and must pass `checkScript` before a card shows. An edited script is checked again.
- **Lanes:** `checkScript` parsing needs no runspace. The analyzer runs in its own runspace on the thread pool, and never touches the main runspace.
- **Size bounds:** scripts at most 20 000 chars; output to the model at most 8 000 chars (the end kept); at most 200 rename pairs; at most 1 000 paths.
- **Not elevated by the agent:** an `Invoke-PcAdmin` command gets the `admin` risk tag. `denied` in the run reply is reported to the model so it can propose `Invoke-PcAdmin` (on a new card).
- **Rulings:**
  - The settings are an inline hashtable rather than a `.psd1` file; one less resource, and the same rules.
  - Rename takes `{path, newName}` (a name, not a path), like `Rename-Item`.

## Review Focus

- **Card keyboard handling:** Enter on the focused Run button runs, Esc dismisses, Ctrl+Enter in the edit box runs the edit. Typing a message while a card is pending declines it with that text as the reason. Checked in the app.
- **Cancel, Stop, /clear or reload while a card waits:** the card shows "cancelled", no command runs, and no result reaches a newer run. Test: the pure card reducer `settleCard`; store logic checked in the app.
- **Output capture with the marker trimmed** (scrollback full) or a terminal not attached: falls back to "(output not available)". Test: `formatRunResult`.
- **Quoting of hostile names** (`'`, `’`, `$`, backtick, `;`) in every generated command. Test: `buildChange` cases.
- **A parse error in an edited script:** shown on the card, and Run is disabled until fixed. Test: checkScript integration test, plus the app.

---

### Task 1: Bridge `checkScript`

**Files:** `AgentOps.cs`, `Engine.cs`, `protocol.ts`, `ipcGuard.ts` (`RENDERER_OPS`), `session.ts` (timeout 60 s), `session.int.test.ts`.

```ts
checkScript: { args: { script: string }; reply: { errors: ScriptIssue[]; warnings: ScriptIssue[]; analyzer: boolean } }
interface ScriptIssue { line: number; column: number; message: string; rule?: string }
```

- **Errors:** parse errors, plus analyzer records of severity Error or ParseError.
- **Warnings:** the analyzer's Warning records.
- **Rules:** PSAvoidUsingCmdletAliases, PSAvoidUsingPositionalParameters, PSAvoidUsingInvokeExpression, PSAvoidUsingPlainTextForPassword, PSAvoidUsingConvertToSecureStringWithPlainText, PSAvoidGlobalVars, PSAvoidUsingEmptyCatchBlock, PSUseApprovedVerbs, PSAvoidUsingWMICmdlet, PSUseDeclaredVarsMoreThanAssignments.

- [ ] Write the integration tests and watch them fail:
  - "checkScript reports parse errors with their position": `Get-ChildItem (` gives 1+ error on line 1
  - a valid script gives no errors
  - with the analyzer available, `gci` gives a warning with rule PSAvoidUsingCmdletAliases; otherwise `analyzer` is false
- [ ] Implement, then run `pnpm test:int -t "checkScript"`.
- [ ] Commit.

### Task 2: Changing tools (pure)

**Files:**
- `src/shared/agentTools.ts`: `CHANGE_TOOLS` (`changes: true`) and `PANEL_TOOLS` (`select_items`, `navigate`; `changes: false`); `AGENT_TOOLS` = all of them.
- `lib/agentChanges.ts` and its test.
- `lib/agentTools.ts` `parseToolArgs` delegates the new names.

```ts
export type ChangeArgs =
  | { name: 'run_command'; script: string; explanation: string }
  | { name: 'copy_items' | 'move_items'; paths: string[]; destination: string; force: boolean }
  | { name: 'rename_items'; items: { path: string; newName: string }[] }
  | { name: 'delete_items'; paths: string[]; permanent: boolean }
  | { name: 'new_folder'; path: string }
export interface Change { title: string; script: string; job: string | null; rows: [string, string][]; check: boolean }
export function parseChangeArgs(name: string, o: Record<string, unknown>): ChangeArgs
export function buildChange(a: ChangeArgs, resolve: (p: string) => string): Change
export function riskTags(script: string, panelDirs: string[]): string[]   // 'deletes', 'force', 'recursive', 'admin', 'outside panels'
export function formatRunResult(r: { script: string; success: boolean; denied: boolean; output: string | null; edited: boolean }): string
export type CardStatus = 'pending' | 'editing' | 'running' | 'ran' | 'failed' | 'declined' | 'cancelled'
export interface Card { title, script, rows, tags, warnings: string[], job: string | null, status: CardStatus, note?: string }
export function settleCard(v: AgentView, callId: string, patch: Partial<Card>): AgentView
```
- `check`: true only for `run_command`; generated scripts skip `checkScript`.
- `newName` containing `\ / : * ? " < > |` is an error.
- Delete permanently uses `deleteCmd(…, true, fs)`.
- `job` is set only for FileSystem copy/move/delete with no archive.

- [ ] Tests:
  - building each tool
  - hostile names quoted
  - archive and registry variants
  - job variants
  - every risk tag
  - `formatRunResult`: success, failure, denied, no output, truncated to the last 8 000 chars, edited
  - `settleCard`
  - `parseChangeArgs` errors
- [ ] Watch them fail, implement, watch them pass. Commit.

### Task 3: Cards, running, output

**Files:** `lib/agent.ts` (`AgentEntry.card?: Card`; `addCard`), `store/agent.ts`, `store/core.ts`, `store/index.ts`, `store/sessions.ts` + `Terminal.tsx` (`mark` capture), `AgentPane.tsx` (`CardView`), `app.css`, `resources/agent/instructions.md`.

- **The card's lifecycle in `runAgentTool`:**
  1. Parse the arguments and build the change.
  2. If `check` is set, run `checkScript`; errors go back to the model as `Error: the script does not parse: …` (no card).
  3. Add the card, then `state: 'approval'`.
  4. If `agentAllowChanges` is on, run at once.
  5. Otherwise await the decision: `run`, `job`, or `decline(reason)`.
  6. On run: card status `running`, `mark` the terminal, `request('run', typed)`, a 150 ms settle, read the lines, `formatRunResult`, card status `ran` or `failed`.
- **Edit:** the card's textarea. Ctrl+Enter or Run re-checks (always the analyzer and parse); errors are shown on the card and Run stays disabled until fixed.
- **No card:**
  - `select_items {paths, side?: 'active'|'other', add?}` → `onSelect`; all paths must be in one folder.
  - `navigate {path, side?}` → `load(side, path, {cd: side === active})`.
- **Waiting cards are cancelled by:**
  - `agentCancel` and `agentReset`: pending cards become `cancelled`, resolvers are dropped, and `agentAllowChanges` resets.
  - Sending a message while a card is pending: declined with that text as the reason.
- **Card UI:**
  - a title line, the script highlighted (editable when editing), the rename table, tags as chips, warnings
  - buttons Run (focused when shown), Edit, Run as job, Dismiss; the "Allow changes for this chat" checkbox
  - Esc on the card dismisses
- [ ] `pnpm typecheck && pnpm lint && pnpm test`. Commit.

### Task 4: Docs, verification, review, PR

- [ ] CLAUDE.md Agent section.
- [ ] Back up config.json and session.json, then drive the app against a mock that calls tools:
  - `copy_items` gives a card; Run copies, and the result reaches the mock with the output
  - `rename_items` gives the table; Dismiss gives "declined"
  - `run_command` with a parse error never shows a card
  - allow-for-chat runs without a card
  - restore the config
- [ ] Full tests, final review, fixes, PR.
