// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent pane's pure logic: the transcript built from AgentEvents, the state text sent with each
// message, slash commands, keys and provider helpers. Unit-tested in agent.test.ts.

import type { AgentDock, AgentEvent, AgentProvider, AgentState, ProviderKind, Usage } from '@shared/agent'
import type { LastError } from '@shared/protocol'
import { formatLastError } from './agentTools'
import type { Card } from './agentChanges'
import { TERMINAL_KEYS } from './keys'

export type AgentEntryKind = 'user' | 'assistant' | 'tool' | 'error' | 'note'

export interface AgentEntry {
  id: number
  kind: AgentEntryKind
  text: string
  /** A tool entry's call, so its result summary lands on it (toolSummary). */
  callId?: string
  /** A changing tool's confirmation card. */
  card?: Card
  /** Shown folded (an adopted explanation, #174): the first FOLD_LINES lines, then "Show all". */
  fold?: boolean
}

export const FOLD_LINES = 20

/** The first FOLD_LINES lines, not cutting inside a code fence; null when the text is no longer than that. */
export function foldText(text: string): string | null {
  const lines = text.split('\n')
  if (lines.length <= FOLD_LINES) return null
  const head = lines.slice(0, FOLD_LINES)
  const fences = head.filter((l) => /^\s*(```|~~~)/.test(l)).length
  if (fences % 2) head.push('```')
  return `${head.join('\n')}\n\n…`
}

export interface AgentView {
  entries: AgentEntry[]
  state: AgentState
  step: number
  /** The running tool's name, or the error. */
  detail: string
  usage: Usage | null
  /** The last assistant entry still receives text. */
  streaming: boolean
}

let nextId = 1

export const emptyAgentView = (): AgentView => ({ entries: [], state: 'idle', step: 0, detail: '', usage: null, streaming: false })

export function addEntry(v: AgentView, kind: AgentEntryKind, text: string): AgentView {
  return { ...v, entries: [...v.entries, { id: nextId++, kind, text }], streaming: false }
}

/** A tool call's arguments as a short line: the JSON values, space separated. */
function shortArgs(args: string): string {
  let text: string
  try {
    const v: unknown = JSON.parse(args || '{}')
    const values = typeof v === 'object' && v !== null ? Object.values(v) : [v]
    text = values.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
  } catch {
    text = args
  }
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

export function reduceAgent(v: AgentView, e: AgentEvent): AgentView {
  switch (e.t) {
    case 'text': {
      const last = v.entries.at(-1)
      if (v.streaming && last?.kind === 'assistant') {
        return { ...v, entries: [...v.entries.slice(0, -1), { ...last, text: last.text + e.delta }] }
      }
      return { ...addEntry(v, 'assistant', e.delta), streaming: true }
    }
    case 'tool':
      return {
        ...v,
        entries: [...v.entries, { id: nextId++, kind: 'tool', text: `${e.call.name} ${shortArgs(e.call.args)}`.trim(), callId: e.call.id }],
        streaming: false,
      }
    case 'done':
      return { ...v, usage: e.usage ?? v.usage, streaming: false }
    case 'state': {
      const next: AgentView = { ...v, state: e.state, step: e.step, detail: e.detail ?? '' }
      if (e.state === 'thinking') return next
      if (e.state === 'error') return { ...addEntry(next, 'error', e.detail ?? 'Error'), state: 'error', detail: e.detail ?? '' }
      return { ...next, streaming: false }
    }
  }
}

/** What the agent is told about the app with each message. */
export interface ContextInfo {
  activeSide: 'left' | 'right'
  activePath: string
  activeProvider: string
  /** Names of the selected items in the active panel. */
  selected: string[]
  cursor: string | null
  otherPath: string
  otherProvider: string
  /** pwsh's current location. */
  location: string
  psVersion: string
  admin: boolean
  now: Date
}

const MAX_NAMES = 20

export function agentContext(c: ContextInfo): string {
  const names = c.selected.slice(0, MAX_NAMES).join(', ')
  const more = c.selected.length > MAX_NAMES ? ` … and ${c.selected.length - MAX_NAMES} more` : ''
  return [
    `Active panel (${c.activeSide}): ${c.activePath} [${c.activeProvider}]`,
    c.selected.length ? `Selected (${c.selected.length}): ${names}${more}` : 'Selected: none ($sel is the cursor item)',
    `Cursor: ${c.cursor ?? '(none)'}`,
    `Other panel ($target): ${c.otherPath} [${c.otherProvider}]`,
    `pwsh location: ${c.location || '(unknown)'}`,
    `PowerShell ${c.psVersion || '(starting)'}, administrator helper ${c.admin ? 'running' : 'not running'}`,
    `Time: ${c.now.toISOString()}`,
  ].join('\n')
}

export type SlashCommand = { cmd: 'clear' | 'help' | 'model' | 'provider' | 'explain'; arg: string } | { cmd: 'unknown'; arg: string }

const SLASH = ['clear', 'help', 'model', 'provider', 'explain'] as const

export function parseSlash(text: string): SlashCommand | null {
  const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim())
  if (!m) return null
  const cmd = m[1].toLowerCase()
  return (SLASH as readonly string[]).includes(cmd) ? { cmd: cmd as (typeof SLASH)[number], arg: m[2].trim() } : { cmd: 'unknown', arg: m[1] }
}

export const AGENT_HELP = [
  '/clear            start a new conversation',
  '/model <id>       use another model of this provider',
  '/provider <name>  use another configured provider',
  '/explain          explain the last failed command (Ctrl+Shift+E)',
  '/help             this list',
  'Enter sends, Shift+Enter starts a new line, Up/Down recall earlier input, Esc goes back to the panels.',
].join('\n')

/**
 * The pane at start: closed, or with Show agent on startup at the saved dock. last: where opening it puts
 * it (the saved dock; right when the saved value is "hidden", from versions that saved closing).
 */
export function startDock(saved: AgentDock, show: boolean): { dock: AgentDock; last: 'right' | 'bottom' } {
  const last = saved === 'hidden' ? 'right' : saved
  return { dock: show ? last : 'hidden', last }
}

/** Actions whose keys.ps1 keys work while the agent's input has focus. */
const AGENT_PANE_KEYS = new Set(['toggleTerminal', 'toggleAgent', 'agentExplainError', 'newSession', 'settings', 'commandPalette'])

/** -InTerminal actions that put text on the terminal's command line: not from the agent's input. */
const COMMAND_LINE_ACTIONS = new Set(['nameToCmd', 'pathToCmd', 'dirToCmd'])

/**
 * isPrompt: whether a bound action is a keys.ps1 agent prompt; those keys work too, unless they type a character.
 * inTerminal: the chords keys.ps1 marked -InTerminal; they work here too, except those that type on the
 * command line.
 */
export function agentKeyAction(
  chord: string,
  keymap: ReadonlyMap<string, string>,
  isPrompt?: (action: string) => boolean,
  inTerminal?: ReadonlySet<string>,
): string | undefined {
  const fixed = TERMINAL_KEYS[chord]
  if (fixed) return fixed
  const bound = keymap.get(chord)
  if (!bound) return undefined
  if (AGENT_PANE_KEYS.has(bound)) return bound
  if (inTerminal?.has(chord) && !COMMAND_LINE_ACTIONS.has(bound)) return bound
  const typing = !/^(Ctrl|Alt)\+/.test(chord) && !/^(Shift\+)?F\d+$/.test(chord)
  return !typing && isPrompt?.(bound) ? bound : undefined
}

/** Where the input is in its history: -1 = the unsent draft (kept while browsing). */
export interface HistoryPos {
  pos: number
  draft: string
}

/**
 * Up (-1) / Down (1) in the input history. Up stops at the oldest entry; Down past the newest gives the
 * draft back. null: nothing to do (the key keeps its normal meaning).
 */
export function recallHistory(history: readonly string[], at: HistoryPos, dir: -1 | 1, current: string): (HistoryPos & { text: string }) | null {
  if (!history.length) return null
  if (dir < 0) {
    if (at.pos === 0) return null
    const pos = at.pos === -1 ? history.length - 1 : at.pos - 1
    const draft = at.pos === -1 ? current : at.draft
    return { pos, draft, text: history[pos] }
  }
  if (at.pos === -1) return null
  if (at.pos + 1 < history.length) return { pos: at.pos + 1, draft: at.draft, text: history[at.pos + 1] }
  return { pos: -1, draft: '', text: at.draft }
}

export type Focus = 'panel' | 'terminal' | 'agent'

/** Ctrl+O: panels → terminal → agent (when shown) → panels. */
export function nextFocus(focus: Focus, agentShown: boolean): Focus {
  if (focus === 'panel') return 'terminal'
  if (focus === 'terminal' && agentShown) return 'agent'
  return 'panel'
}

/**
 * Ctrl+Tab (dir 1) / Ctrl+Shift+Tab (-1): terminal → left panel → right panel → agent (when shown) → terminal.
 * A panel stop makes that panel the active one.
 */
export function cycleFocus(focus: Focus, active: 'left' | 'right', agentShown: boolean, dir: 1 | -1): { focus: Focus; active: 'left' | 'right' } {
  const stops = ['terminal', 'left', 'right', ...(agentShown ? ['agent'] : [])] as const
  const at = focus === 'panel' ? active : focus === 'agent' && !agentShown ? 'terminal' : focus
  const i = stops.indexOf(at as (typeof stops)[number])
  const next = stops[(i + dir + stops.length) % stops.length]
  return next === 'left' || next === 'right' ? { focus: 'panel', active: next } : { focus: next as Focus, active }
}

export function removedProviders(before: AgentProvider[], after: AgentProvider[]): string[] {
  const kept = new Set(after.map((p) => p.id))
  return before.filter((p) => !kept.has(p.id)).map((p) => p.id)
}

export function newProviderId(kind: ProviderKind, existing: AgentProvider[]): string {
  const ids = new Set(existing.map((p) => p.id))
  if (!ids.has(kind)) return kind
  let n = 2
  while (ids.has(`${kind}-${n}`)) n++
  return `${kind}-${n}`
}

/** Adds a tool's result summary to its entry ("list_dir C:\x → 12 items"). */
export function toolSummary(v: AgentView, callId: string, summary: string): AgentView {
  const i = v.entries.findIndex((e) => e.callId === callId)
  if (i < 0) return v
  const entries = [...v.entries]
  entries[i] = { ...entries[i], text: `${entries[i].text} → ${summary}` }
  return { ...v, entries }
}

/** The last n lines of a terminal, with trailing spaces and the empty lines at the end dropped. */
export function terminalTail(lines: readonly string[], n: number): string {
  const trimmed = lines.map((l) => l.trimEnd())
  let end = trimmed.length
  while (end > 0 && !trimmed[end - 1]) end--
  return n > 0 ? trimmed.slice(Math.max(0, end - n), end).join('\n') : ''
}

/** The message /explain, the error chip and Ctrl+Shift+E send. */
export function explainPrompt(e: LastError, tail: string): string {
  return [
    'Explain why my last command failed and propose a fix.',
    '',
    formatLastError(e),
    '',
    'Terminal (last lines):',
    '```',
    tail,
    '```',
  ].join('\n')
}
/** The message of an error from an IPC call, without Electron's "Error invoking remote method …" prefix. */
export function ipcError(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '')
}
