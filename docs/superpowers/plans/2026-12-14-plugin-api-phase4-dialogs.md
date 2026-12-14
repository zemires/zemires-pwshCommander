# Plugin API phase 4: declarative dialogs (#21) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `Show-PcDialog` lets a plugin describe a form; the app draws it in its own style, previews it from the background pool and, on OK, types the command the plugin builds into the session.

**Architecture:** The cmdlet validates the fields, keeps the dialog (scriptblocks as text, items as plain objects) in a process-wide registry under an id and sends `{t:'dialog'}`; it returns at once. The renderer queues the dialog like overwrite questions and shows `FormDialog`. Three bridge ops act on the registry: `dialogPreview` (the `-Preview` text runs in the Lister pool, rows come back as a table), `dialogOk` (the `-Command` text runs in the pool, and its result is queued in the main lane as a typed request with this request's id, so the reply comes with the next prompt like `run`) and `dialogClose`. The renderer sends them to the session the dialog came from (`IPC.dialogRequest(sessionId, op, args)`), not the active one.

**Tech Stack:** C# bridge (net8.0-windows, System.Management.Automation), TypeScript (Electron main, React renderer), vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-plugin-tools-design.md` ("Dialogs — Show-PcDialog", "Calls made during review": fire-and-forget, scriptblocks as text). Issue #21.

## Global Constraints

- Field types: Text, Bool, Choice, Number, Path (with browse), Multiline.
- Fire-and-forget: `Show-PcDialog` returns at once. `-Preview` runs in the pool (debounced); on OK `-Command` returns PowerShell text that is **typed** in the main lane (Shift+Enter: as job where supported). Scriptblocks travel as text: only plugin functions and their parameters are available, no closures.
- Keyboard-first: Tab, Enter, Esc. The dialog never executes hidden work.
- Never touch the main runspace off the pipeline thread; the pool has no user session state.
- Plugin UI looks like the app (zemires tokens), no plugin HTML.
- Quote PowerShell literals with `q()` / `Engine.Quote`. Pin exact dependency versions (none are added).

## Review Focus

1. A preview or command scriptblock that throws, returns nothing, returns strings, hashtables or objects with many properties: the dialog shows an error line or a table, never hangs (stopped after 10 s).
2. A dialog from a session that is not the active one: its preview and OK go to that session.
3. Several `Show-PcDialog` calls in a row, or one while another dialog is open: they queue, none is lost; closing drops the registration.
4. Values of each type reach the scriptblocks typed (bool, double, string); Choice without Options, duplicate names and unknown types are refused at `Show-PcDialog`.
5. `$Items` default (`$sel` at the time of the call) reaches the pool as plain objects (FileInfo, strings, note-property copies), never PSObjects bound to the main runspace.

---

### Task 1: Show-PcDialog and the dialog ops in the bridge

**Files:**
- Create: `bridge/PwshCommander.Bridge/Dialogs.cs` (`ShowDialogCmdlet`, `Dialogs` registry)
- Modify: `bridge/PwshCommander.Bridge/Engine.cs` (ops `dialogPreview`, `dialogClose`; `dialogOk` special-cased in `HandleRequest`)
- Modify: `src/shared/protocol.ts`, `src/main/session.ts` (`REQUEST_TIMEOUTS.dialogOk = null`)
- Test: `src/main/session.int.test.ts` (`describe('dialogs')` inside `describe('plugins')`)

**Interfaces:**
- Produces (protocol.ts):
  - `PcDialogFieldType = 'text' | 'bool' | 'choice' | 'number' | 'path' | 'multiline'`
  - `PcDialogField { name: string; label: string; type: PcDialogFieldType; default: string | number | boolean | null; options?: string[]; min?: number; max?: number; folder?: boolean }`
  - `PcDialogValues = Record<string, string | number | boolean>`
  - event `{ t: 'dialog'; id: string; title: string; fields: PcDialogField[]; preview: boolean; job: boolean; ok: string }`
  - ops `dialogPreview { args: {id, values}; reply: DialogPreview }`, `dialogOk { args: {id, values, asJob?}; reply: BridgeOps['run']['reply'] }`, `dialogClose { args: {id}; reply: Record<string, never> }`
  - `DialogPreview { columns: string[]; rows: string[][]; more: boolean }` (at most 200 rows, 8 columns)
- Cmdlet: `Show-PcDialog -Title <string> -Fields <hashtable[]> [-Preview <scriptblock>] -Command <scriptblock> [-Items <PSObject[]>] [-Job] [-OkLabel <string>]`. Field keys (case-insensitive): `Name` (required, unique), `Label` (default Name), `Type` (default Text; the six types, case-insensitive), `Default`, `Options` (Choice, required), `Min`/`Max` (Number), `Folder` (Path: pick a folder). Scriptblocks receive `param($Values, $Items, $AsJob)`; `$Values` is a case-insensitive hashtable; `$Items` defaults to `$sel`.

- [ ] **Step 1: Write the failing tests** (`describe('dialogs')`, a fixture plugin `Dlg` with `function Get-PcDlgRows($Values, $Items) { … }`):
  - `sends the form and returns at once`: `Show-PcDialog -Title T -Fields @{Name='A'},@{Name='B';Type='bool';Default=$true},@{Name='C';Type='Choice';Options='x','y'} -Command {'x'} -Items 'one'` → event `dialog` with `fields` `[{name:'A',label:'A',type:'text',default:''},{name:'B',type:'bool',default:true},{name:'C',type:'choice',options:['x','y'],default:'x'}]`, `preview:false`, `job:false`, `ok:'OK'`.
  - `refuses bad fields`: no Name, duplicate Name, Type 'Slider', Choice without Options → each a terminating error naming the field; no event.
  - `previews in the pool with plugin functions, values and items`: preview `{ param($Values,$Items) Get-PcDlgRows $Values $Items }` returning `[pscustomobject]@{Old=$_;New=$_.ToUpper()}` per item with `$Values.Suffix` appended → `dialogPreview` reply `columns ['Old','New']`, rows from the items; a preview returning strings → column `Value`; a throwing preview → the request fails with its message; more than 200 rows → `more: true`.
  - `types the command on OK`: command `{ param($Values,$Items,$AsJob) "Set-Content -LiteralPath $(…) -Value '$($Values.A)'$(if ($AsJob) {' # job'})" }` → `dialogOk` resolves with `success: true`, the file has the value, `Get-History -Count 1` holds the line; the registration is gone (`dialogPreview` then fails with `/closed|unknown dialog/`).
  - `closes`: `dialogClose` then `dialogPreview` fails.
- [ ] **Step 2: Run** `node node_modules/vitest/vitest.mjs run --config vitest.int.config.ts -t "dialogs"` — Expected: FAIL (`Show-PcDialog` not found / unknown op).
- [ ] **Step 3: Implement** `Dialogs.cs`: registry `ConcurrentDictionary<string, Entry>` (`Entry(string? Preview, string Command, object[] Items, bool Job)`); `Values(JsonElement)` → `Hashtable(StringComparer.OrdinalIgnoreCase)` typed per field; `Preview(Lister, id, values)` via `lister.Invoke` (`[scriptblock]::Create(text)` invoked with `& $sb $Values $Items $false`), timeout 10 s, table shaping (strings → `Value`; hashtables → keys; objects → non-`PS*` properties of the first row); `Command(Lister, id, values, asJob)` → the text (joined lines; empty → error "the command was empty"), removing the entry. Items: `PSObject.BaseObject` for FileSystemInfo, strings and value types; PSCustomObject → a new PSObject with copies of its note properties. Engine: `dialogOk` in `HandleRequest` runs `Dialogs.Command` in the background, then `Enqueue(new MainRequest { Id = id, Kind = "typed", Script = text })`, replying with the error if it fails.
- [ ] **Step 4: Run** the same command — Expected: PASS. Then `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(plugins): Show-PcDialog and the dialog ops in the bridge`.

### Task 2: The form dialog in the app

**Files:**
- Create: `src/renderer/src/lib/form.ts`, `src/renderer/src/FormDialog.tsx`
- Modify: `src/shared/ipc.ts` (`IPC.dialogRequest`, `IPC.browsePath`), `src/main/ipcGuard.ts` (`dialogOp`, `dialogArgs`), `src/main/index.ts`, `src/preload/index.ts`, `src/renderer/src/store/{types,sessions,core,index}.ts`, `src/renderer/src/Dialogs.tsx`, `src/renderer/src/app.css`
- Test: `src/renderer/src/lib/lib.test.ts`, `src/main/ipcGuard.test.ts`

**Interfaces:**
- `lib/form.ts`: `initialValues(fields: PcDialogField[]): PcDialogValues` (Text/Path/Multiline `''`, Bool `false`, Number `0` clamped to min/max, Choice first option, unless a default of a fitting type); `numberValue(text: string, f: PcDialogField): number | null` (null when not a number; clamped); `formKey(k: {key, shiftKey, ctrlKey, altKey}, type: PcDialogFieldType | null, job: boolean): 'ok' | 'job' | 'cancel' | null` (Enter → ok, except in Multiline where Ctrl+Enter is ok; Shift+Enter → job when `job`, else null; Esc → cancel).
- Dialog kind `{ kind: 'form'; title: string; form: { session: number; e: DialogEvent } }`; store `formQueue` shown when no other dialog is open (like `overwriteAsks`); actions `formPreview(values)`, `formOk(values, asJob)`, `formClose()`.
- `IPC.dialogRequest(sessionId, op: 'dialogPreview'|'dialogOk'|'dialogClose', args)`; `IPC.browsePath(folder: boolean, start: string): string | null`.

- [ ] **Step 1: Write the failing tests**: `initialValues`, `numberValue`, `formKey` cases above; ipcGuard `dialogOp` refuses other ops and `dialogArgs` refuses a non-string id or values that are not string/number/boolean.
- [ ] **Step 2: Run** `node node_modules/vitest/vitest.mjs run -t "form dialog|dialogOp"` — Expected: FAIL (missing module/export).
- [ ] **Step 3: Implement** the lib, guard, IPC, store queue and `FormDialog` (labels with `&` accelerators through `Mn`; Path fields with a browse button; preview table under the fields, debounced 300 ms, a newer preview wins; error line; buttons OK label / As job / Cancel; a click outside does nothing; closing sends `dialogClose`; OK shows "Running…" and closes on the reply, an error stays in the dialog).
- [ ] **Step 4: Run** unit tests, `pnpm typecheck`, `pnpm lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugins): form dialogs in the app`.

### Task 3: Sample, docs

**Files:**
- Create: `docs/plugin-sample/Renamer/{plugin.psd1, Renamer.ps1}` (find/replace with Regex and Case; preview Old/New; command `Rename-Item -LiteralPath … -NewName …` lines; a menu entry "Rename with pattern…" and command `renamer`)
- Modify: `docs/plugins.md` (Dialogs section, cmdlet row, sample), `README.md`, `CLAUDE.md` (Plugins: dialogs bullet)
- Test: `src/main/session.int.test.ts` (`documented sample plugin` → `Renamer`: preview rows and OK renames two files)

- [ ] **Step 1: Write the failing test** (Renamer loads, its dialog event, a preview with Find `a` Replace `b` shows the new names, OK renames).
- [ ] **Step 2: Run** `-t "documented sample"` — Expected: FAIL (no sample).
- [ ] **Step 3: Write** the sample and docs.
- [ ] **Step 4: Run** the full suite: typecheck, lint, unit, integration — Expected: PASS.
- [ ] **Step 5: Commit** `docs(plugins): dialogs and the Renamer sample`.
