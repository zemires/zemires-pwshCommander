# Agent Phase 2 (pane, docking, settings) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A terminal-styled agent pane next to the terminal. It docks right or bottom, or is hidden, with a status line (provider · model · state) and plain chat with the configured model. Settings gets an Agent tab for providers, keys, model and options.

**Architecture:**
- Pure logic lives in `src/renderer/src/lib`, unit-tested in `lib/agent.test.ts`: the transcript reducer, the context text, slash commands and markdown.
- A store module `store/agent.ts` (bound in `store/index.ts`) talks to `window.pc.agent*` from Phase 1.
- Components: `AgentPane.tsx`, and an Agent tab in `Settings.tsx`.
- Main gains one channel, `agentInstructionsPath`, for "View default instructions".

**Tech Stack:** React 19, the existing store, xterm palette from `Terminal.tsx`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-agent-design.md` (sections "Agent pane (UI)" and "Settings"). Phase 1: PR #44, branch `feature/agent`; this branch is stacked on it.

## Global Constraints

- No new dependencies. Markdown is rendered by our own small parser into React elements, never with `dangerouslySetInnerHTML`.
- Keys never reach the renderer. The key field is write-only (`agentSetSecret`), and the UI shows only stored / not stored.
- Terminal look:
  - terminal font family, size and line height from config (`fontStack(…, FALLBACK)` as the terminal uses them)
  - colors from the terminal `THEME` (export it from `Terminal.tsx`)
  - cyan only for focus and the prompt
- Every new UI action goes into `ACTION_TITLES`, `DEFAULT_KEYS` and `resources/keys.ps1` together (an integration test compares them).
- Panels and the prompt never wait on the agent. Sending is fire-and-forget, and events update the store.

## Review Focus

- A reply streams while the user switches dock or closes the pane: nothing is lost, and reopening shows the transcript. Test: `reduceAgent` keeps entries; the state lives in the store, not the component.
- An `error` event without any text, then a new send: the error shows once, and the next reply starts a new assistant entry. Test: `reduceAgent` "error then new reply".
- An unclosed code fence while streaming renders as code to the end, not as broken text. Test: `parseMarkdown` "unclosed fence".
- Ctrl+O, Ctrl+Shift+P, Ctrl+, and the toggleAgent key work while the agent input has focus, and printable keys never leak to the terminal or panels. Test: `agentKeyAction` maps the chords.
- Saving Settings with a provider removed also clears that provider's stored key. Test: `removedProviders` lists the ids.

---

### Task 1: Pure agent logic (`lib/agent.ts`, `lib/markdown.ts`)

**Files:** Create `src/renderer/src/lib/agent.ts`, `src/renderer/src/lib/markdown.ts`, `src/renderer/src/lib/agent.test.ts`

**Interfaces (produces):**
```ts
// lib/agent.ts
export type AgentEntryKind = 'user' | 'assistant' | 'tool' | 'error' | 'note'
export interface AgentEntry { id: number; kind: AgentEntryKind; text: string }
export interface AgentView { entries: AgentEntry[]; state: AgentState; step: number; detail: string; usage: Usage | null; streaming: boolean }
export const emptyAgentView = (): AgentView   // state 'idle', step 0, detail '', usage null, streaming false
export function addEntry(v: AgentView, kind: AgentEntryKind, text: string): AgentView
export function reduceAgent(v: AgentView, e: AgentEvent): AgentView
//  text: appends to the last entry if it is an assistant entry and streaming, else starts one (streaming = true)
//  tool: entry kind 'tool', text `${name} ${shortArgs(args)}` (args JSON values joined by ' ', max 120 chars); streaming = false
//  state: sets state/step/detail; 'error' adds an error entry with detail; any non-'thinking' state ends streaming
//  done: usage = e.usage ?? usage; streaming = false
export interface ContextInfo { activeSide: 'left' | 'right'; activePath: string; activeProvider: string; selected: string[]; cursor: string | null; otherPath: string; otherProvider: string; location: string; psVersion: string; admin: boolean; now: Date }
export function agentContext(c: ContextInfo): string   // lines: "Active panel (left): C:\x [FileSystem]", "Selected (3): a, b, c" (max 20 names, then "… and N more"), "Cursor: x", "Other panel: …", "pwsh location: …", "PowerShell 7.5.0, administrator helper running|not running", "Time: <ISO>"
export type SlashCommand = { cmd: 'clear' | 'help' | 'model' | 'provider' | 'explain'; arg: string } | { cmd: 'unknown'; arg: string }
export function parseSlash(text: string): SlashCommand | null   // null when text does not start with '/'
export const AGENT_HELP: string   // lists /clear, /model <id>, /provider <name|id>, /help (and /explain from Phase 3)
export function agentKeyAction(chord: string, keymap: ReadonlyMap<string, string>): string | undefined
//  TERMINAL_KEYS[chord] ?? (keymap action in AGENT_PANE_KEYS = toggleTerminal, toggleAgent, newSession, settings, commandPalette)
export function removedProviders(before: AgentProvider[], after: AgentProvider[]): string[]
export function newProviderId(kind: ProviderKind, existing: AgentProvider[]): string   // kind, kind-2, kind-3 …
// lib/markdown.ts
export type Inline = { t: 'text' | 'code' | 'bold'; text: string }
export type Block = { t: 'p'; inlines: Inline[] } | { t: 'h'; inlines: Inline[] } | { t: 'code'; lang: string; text: string } | { t: 'list'; ordered: boolean; items: Inline[][] }
export function parseMarkdown(text: string): Block[]
export function parseInline(text: string): Inline[]   // `code`, **bold**; everything else text
```

- [ ] Write the tests:
  - **reduceAgent**:
    - "streams into one entry"
    - "tool line"
    - "error then new reply": two separate assistant entries, one error entry
    - "done keeps usage"
  - **agentContext**:
    - "limits names"
    - "marks no selection" with `Selected: none`
  - **parseSlash**:
    - `/model gpt-5` gives `{cmd:'model', arg:'gpt-5'}`
    - `/x` gives unknown
    - `hi` gives null
  - **agentKeyAction**: Ctrl+O, Ctrl+Shift+A (bound to toggleAgent) and plain A (undefined)
  - **removedProviders**
  - **newProviderId**
  - **parseMarkdown**:
    - paragraphs split by a blank line
    - ```` ```powershell ```` fence
    - "unclosed fence"
    - `- a` / `1. b` lists
    - `# h`
    - inline code and bold
- [ ] Run them and watch them fail. Implement, then watch them pass: `pnpm exec vitest run src/renderer/src/lib/agent.test.ts`.
- [ ] Commit `feat(agent): transcript, context and markdown logic`.

### Task 2: Store module and main channel

**Files:**
- Create: `src/renderer/src/store/agent.ts`
- Modify: `store/types.ts`, `store/core.ts`, `store/index.ts`, `store/sessions.ts` (init subscribes `window.pc.onAgent`), `store/actions.ts`, `src/shared/ipc.ts` + `src/preload/index.ts` + `src/main/index.ts` (`agentInstructionsPath: 'agent:instructionsPath'` → `Promise<string>`, the shipped instructions.md path), `src/renderer/src/lib/keys.ts` (`DEFAULT_KEYS['Ctrl+Shift+A'] = 'toggleAgent'`), `resources/keys.ps1`

**Interfaces (produces):**
- `State.agent: AgentView` and `State.focus: 'panel' | 'terminal' | 'agent'`. `setFocus` accepts `'agent'`.
- Store methods:
  - `agentSend(text)`: slash commands are handled locally. Otherwise it adds a user entry and calls `window.pc.agentSend(text, agentContext(…))`. A rejection adds an error entry.
  - `agentCancel()`.
  - `agentReset()`: clears entries and calls `window.pc.agentReset()`.
  - `onAgentEvent(e)`: `reduceAgent`. A `tool` event in Phase 2 is answered at once with `agentToolResult(id, 'Tool not available yet.')`.
  - `setAgentDock(dock)`: saves `agentDock` and focuses the agent when it is shown, the panel when hidden.
  - `setAgentSize(f)`: clamped to `LIMITS.agentSize`, saved on mouse up through `saveConfig`.
  - `setAgentModel(model)` and `setAgentProvider(id)`: saveConfig `agent: {...config.agent, model|provider}`.
  - `agentModels(): Promise<string[]>` for the active provider. Returns [] on error and flashes it.
- Actions and `ACTION_TITLES`:
  - `toggleAgent`: hidden → the last dock (`lastDock`, default `'right'`) and focus. Open and focused → hide and focus the panel. Open but not focused → focus.
  - `agentDockRight`, `agentDockBottom`
  - `agentNewChat` (= /clear)
  - `editAgentInstructions` (`window.pc.openAgentInstructions()`)
  - `viewAgentInstructions` (`viewPath(await agentInstructionsPath(), 'FileSystem', -1)`)
- `toggleTerminal` cycles panel → terminal → agent (when not hidden) → panel.

- [ ] Write a test in `lib/agent.test.ts` for a pure helper `nextFocus(focus, agentShown): Focus`, the Ctrl+O cycle. Watch it fail, implement it, watch it pass.
- [ ] Implement the store module and wiring. Then `pnpm typecheck`.
- [ ] Run `pnpm test:int -t "keys"`. Expected: the shipped keys.ps1 equals `DEFAULT_KEYS`. Add `Set-PcKey Ctrl+Shift+A toggleAgent` under "app", and the new action ids to the comment list.
- [ ] Commit `feat(agent): store module, actions and keys`.

### Task 3: AgentPane and docking layout

**Files:** Create `src/renderer/src/AgentPane.tsx`. Modify `App.tsx` (the terminal row becomes `.term-row.dock-<dock>`: Terminal, `.agent-splitter`, AgentPane; hidden = Terminal only), `Terminal.tsx` (export `THEME`, `FALLBACK`), `app.css`

Pane layout, top to bottom:
1. **Status line** `.agent-status`:
   - a dot colored by state (idle: muted, thinking/tool: cyan pulsing, error: red)
   - provider name
   - a model button that opens a small menu of `agentModels()` plus the current model, keyboard-navigable; picking calls `setAgentModel`
   - the state text: `idle`, `thinking · step 2`, `tool · list_dir`, or `error: …`
   - token usage `↑in ↓out` when known
   - buttons: Stop (while running), New chat, Dock right, Dock bottom, Close
2. **Transcript** `.agent-log`, scrolling and sticky to the bottom while at the bottom:
   - user entries as `❯ text` (prompt in cyan)
   - assistant entries rendered from `parseMarkdown`, with code blocks highlighted via the lazy `lib/highlight.ts` (`powershell` default)
   - tool entries dimmed with `· `
   - errors in red, notes muted
3. **Input** `.agent-input`: a textarea with a `❯` prompt.
   - Enter sends and Shift+Enter adds a new line.
   - Up/Down on the first/last line walk the history (last 50 inputs, this run).
   - Esc focuses the panel; Ctrl+C while running cancels (no text selected).
   - Keys from `agentKeyAction` dispatch. Every keydown stops propagation, so panels never see it.
   - When no provider or model is set, a note line says "Choose a provider and model in Settings → Agent (Ctrl+,)".

The splitter drags `agentSize` (share of the terminal row: width for right, height for bottom), saved on mouse up. Focus border: `.agent-pane.is-focused` gets a cyan accent like `.terminal-area.is-focused`.

- [ ] Implement, `pnpm typecheck && pnpm lint`.
- [ ] Commit `feat(agent): agent pane and docking`.

### Task 4: Settings Agent tab

**Files:** Modify `Settings.tsx` (tabs "General" and "Agent": the existing content moves under General; Ctrl+Tab switches), `app.css`

The Agent tab contains:
- **Provider list:** each row shows name, kind and key status. Buttons: Add (a select of kinds without `copilot`, which is Phase 5), Remove.
- **Selected provider form:** Name, Base URL (placeholder from `PROVIDER_DEFAULTS`), and for Azure: Deployment and API version.
- **API key:**
  - a password field plus a Save key button → `agentSetSecret`
  - Clear key, then refresh `agentSecretStatus`
  - a "No key needed" hint for Ollama
- **Test:** `agentTest(id)` on the saved provider. It first saves the draft providers, then shows "OK · N models" or the error.
- **Use:** "Provider in use" select, and Model (input + datalist from the last test/models call).
- **Numbers:** Max steps (`AGENT_LIMITS.maxSteps`), and Temperature (empty = default, 0–2).
- **Checkbox:** "Offer the agent after a failed command" (`errorHint`).
- **Buttons:** Edit my instructions (agent.md), View default instructions.

Accelerators stay unique within the tab. Save writes `agent` with the rest. Keys of removed providers are cleared (`removedProviders` → `agentSetSecret(id, '')`). Cancel restores the original.

- [ ] Implement, `pnpm typecheck && pnpm lint && pnpm test`.
- [ ] Commit `feat(agent): Settings Agent tab`.

### Task 5: Docs and verification

- [ ] `CLAUDE.md`: add an "Agent" section (main modules, secrets, IPC channels, pane, keys, settings, instructions overlay), short, in the file's style.
- [ ] Run the app (`pnpm dev`). Check:
  - Ctrl+Shift+A opens the pane on the right; the dock buttons move it to the bottom, then close it; after a restart the dock is kept.
  - Settings → Agent: add Ollama (or an OpenAI-compatible server); Test lists models; choose a model; Save.
  - Send "hello": the reply streams and the status shows thinking → idle; Stop cancels.
  - config.json holds no key.
  - The panels stay usable while it streams.
- [ ] `pnpm typecheck && pnpm lint && pnpm test && pnpm test:int`.
- [ ] Commit `docs(agent): CLAUDE.md agent section`, push, and open a PR to `feature/agent`.
