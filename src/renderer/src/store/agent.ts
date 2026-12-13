import { AGENT_LIMITS, type AgentDock, type AgentEvent, type ToolCall } from '@shared/agent'
import { AGENT_HELP, addEntry, agentContext, emptyAgentView, explainPrompt, parseSlash, reduceAgent, terminalTail, toolSummary } from '../lib/agent'
import {
  capsFrom,
  formatDirSize,
  formatFileHead,
  formatFind,
  formatLastError,
  formatListing,
  parseToolArgs,
  resolveToolPath,
  type ToolArgs,
} from '../lib/agentTools'
import { UP } from '../lib/entries'
import { ACTION_TITLES } from './actions'
import { other, type SessionInfo } from './types'
import type { Store } from './index'

/** The agent pane: chat with the configured model (main runs it), docking, model and provider choice. */

export function initAgent(this: Store): void {
  window.pc.onAgent((e) => this.onAgentEvent(e))
}

export function onAgentEvent(this: Store, e: AgentEvent): void {
  this.set({ agent: reduceAgent(this.state.agent, e) })
  if (e.t === 'tool') void this.runAgentTool(e.call)
}

/**
 * Runs a tool call and sends its result; read-only tools run at once. A failure goes back to the model as
 * "Error: …". A result from an earlier conversation or message (agentGen changed) is dropped.
 */
export async function runAgentTool(this: Store, call: ToolCall): Promise<void> {
  const gen = this.agentGen
  let result: string
  let summary: string
  try {
    ;[result, summary] = await toolResult.call(this, parseToolArgs(call.name, call.args))
  } catch (e) {
    result = `Error: ${(e as Error).message}`
    summary = 'failed'
  }
  if (gen !== this.agentGen) return
  window.pc.agentToolResult(call.id, result)
  this.set({ agent: toolSummary(this.state.agent, call.id, summary) })
}

const count = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`

/** The result text for the model and a short summary for the transcript. */
async function toolResult(this: Store, a: ToolArgs): Promise<[string, string]> {
  const base = this.state[this.state.active].path
  const path = (p: string): string => resolveToolPath(p, base)
  switch (a.name) {
    case 'get_context':
      return [this.agentContextText(), 'state']
    case 'list_dir': {
      const l = await window.pc.request('list', { path: path(a.path) })
      return [formatListing(l, a.max), count(l.items.length, 'item')]
    }
    case 'read_file': {
      const h = await window.pc.request('read', { path: path(a.path), max: a.maxBytes })
      return [formatFileHead(h), h.binary ? 'binary' : `${h.size} bytes`]
    }
    case 'find_items': {
      const paths = (a.args.paths.length ? a.args.paths : [base]).map(path)
      const r = await window.pc.request('find', { ...a.args, paths })
      return [formatFind(r), `${r.items.length}${r.more ? '+' : ''} found`]
    }
    case 'dir_size': {
      const p = path(a.path)
      const r = await window.pc.request('dirSize', { path: p })
      return [formatDirSize(p, r), `${r.size} bytes`]
    }
    case 'read_terminal': {
      const text = this.terminalText(this.state.activeSession, a.lines)
      return [text || '(the terminal is empty)', count(text ? text.split('\n').length : 0, 'line')]
    }
    case 'get_last_error': {
      const e = activeSession.call(this)?.lastError
      return [formatLastError(e), e ? 'failed command' : 'none']
    }
    case 'get_help': {
      const h = await window.pc.request('help', { name: a.command })
      return [`${h.name} (${h.kind})\n\n${h.text}`, h.kind || 'help']
    }
  }
}

function activeSession(this: Store): SessionInfo | undefined {
  return this.state.sessions.find((s) => s.id === this.state.activeSession)
}

/** A session's last terminal lines as text (empty when its terminal is not shown yet). */
export function terminalText(this: Store, id: number, lines: number): string {
  return terminalTail(this.terminalReaders.get(id)?.() ?? [], lines)
}

/**
 * Sends the agent what pwshCommander offers: the bridge's cmdlet syntax (fetched once per run), the commands
 * of keys.ps1 and the UI actions. Runs when keys.ps1 loads; the first message waits for it.
 */
export function sendAgentCaps(this: Store): Promise<void> {
  this.agentCmdlets ??= window.pc.request('agentCaps', {}).then(
    (r) => r.cmdlets,
    () => {
      this.agentCmdlets = null
      return ''
    },
  )
  const cmdlets = this.agentCmdlets
  this.agentCapsReady = cmdlets.then((c) => {
    window.pc.agentSetCaps(capsFrom(c || '(not available)', this.state.keysDef?.commands ?? [], ACTION_TITLES))
  })
  return this.agentCapsReady
}

/** The state of the panels and the session, sent along with each message. */
export function agentContextText(this: Store): string {
  const s = this.state
  const a = s[s.active]
  const o = s[other(s.active)]
  const cur = a.entries[a.cursor]
  return agentContext({
    activeSide: s.active,
    activePath: a.path,
    activeProvider: a.provider,
    selected: [...a.selected],
    cursor: cur && cur !== UP ? cur.n : null,
    otherPath: o.path,
    otherProvider: o.provider,
    location: this.shellLocation,
    psVersion: s.psVersion,
    admin: s.admin,
    now: new Date(),
  })
}

function note(this: Store, text: string): void {
  this.set({ agent: addEntry(this.state.agent, 'note', text) })
}

/** Sends a message (slash commands run here). shown: the transcript's text, when it differs from what is sent. */
export function agentSend(this: Store, text: string, shown?: string): void {
  const t = text.trim()
  if (!t) return
  const slash = shown === undefined ? parseSlash(t) : null
  if (slash) {
    switch (slash.cmd) {
      case 'clear':
        return this.agentReset()
      case 'help':
        return note.call(this, AGENT_HELP)
      case 'model':
        if (!slash.arg) return note.call(this, `Model: ${this.state.config.agent.model || '(none)'}`)
        return void this.setAgentModel(slash.arg)
      case 'provider': {
        const ps = this.state.config.agent.providers
        if (!slash.arg) return note.call(this, `Providers: ${ps.map((p) => p.name).join(', ') || '(none: add one in Settings → Agent)'}`)
        const q = slash.arg.toLowerCase()
        const p = ps.find((x) => x.id.toLowerCase() === q || x.name.toLowerCase() === q)
        if (!p) return note.call(this, `No provider named ${slash.arg}`)
        return void this.setAgentProvider(p.id)
      }
      case 'explain':
        return this.agentExplainError()
      default:
        return note.call(this, `Unknown command /${slash.arg}. ${AGENT_HELP.split('\n').find((l) => l.startsWith('/help'))}`)
    }
  }
  if (this.state.agent.state === 'thinking' || this.state.agent.state === 'tool' || this.state.agent.state === 'approval') {
    return note.call(this, 'Still working on the last message: Stop it first (Ctrl+C).')
  }
  const gen = ++this.agentGen
  this.set({ agent: { ...addEntry(this.state.agent, 'user', shown ?? t), state: 'thinking', step: 0, detail: '' } })
  const context = this.agentContextText()
  // The first message of a run waits for the list of commands (the system prompt includes it). /clear or
  // Stop meanwhile (agentGen changed) drops it.
  this.agentWaiting = true
  const ready = (this.agentCapsReady ?? this.sendAgentCaps()).catch(() => undefined)
  ready
    .then(() => {
      if (gen !== this.agentGen) return
      this.agentWaiting = false
      return window.pc.agentSend(t, context)
    })
    .catch((e: Error) => {
      this.set({ agent: { ...addEntry(this.state.agent, 'error', e.message), state: 'error' } })
    })
}

export function agentCancel(this: Store): void {
  // Still waiting to be sent: main has no run to stop, so the message is dropped here.
  if (this.agentWaiting) {
    this.agentWaiting = false
    this.agentGen++
    this.set({ agent: { ...this.state.agent, state: 'idle', step: 0, detail: '', streaming: false } })
    return
  }
  window.pc.agentCancel()
}

export function agentReset(this: Store): void {
  this.agentGen++
  this.agentWaiting = false
  window.pc.agentReset()
  this.set({ agent: emptyAgentView() })
}

/** Shows the pane at a dock (focused), or hides it (the panels get the focus). */
export function setAgentDock(this: Store, dock: AgentDock): void {
  if (dock !== 'hidden') this.lastDock = dock
  this.set({ config: { ...this.state.config, agentDock: dock } })
  this.setFocus(dock === 'hidden' ? 'panel' : 'agent')
  void window.pc.saveConfig({ agentDock: dock }).catch(() => undefined)
}

/** Drag preview of the pane's size; saved with commit. */
export function setAgentSize(this: Store, f: number, commit = false): void {
  const [lo, hi] = AGENT_LIMITS.agentSize
  const agentSize = Math.min(hi, Math.max(lo, f))
  this.set({ config: { ...this.state.config, agentSize } })
  if (commit) void window.pc.saveConfig({ agentSize }).catch(() => undefined)
}

export async function setAgentModel(this: Store, model: string): Promise<void> {
  await this.saveConfig({ agent: { ...this.state.config.agent, model } })
  note.call(this, `Model: ${model}`)
}

export async function setAgentProvider(this: Store, id: string): Promise<void> {
  const p = this.state.config.agent.providers.find((x) => x.id === id)
  await this.saveConfig({ agent: { ...this.state.config.agent, provider: id } })
  note.call(this, `Provider: ${p?.name ?? id}`)
}

/** The active provider's models (empty when it cannot be reached; the error is flashed). */
export async function agentModels(this: Store): Promise<string[]> {
  const id = this.state.config.agent.provider
  if (!id) return []
  try {
    return await window.pc.agentModels(id)
  } catch (e) {
    this.flash(`Models: ${(e as Error).message}`)
    return []
  }
}

/**
 * /explain, Ctrl+Shift+E and the terminal's chip: opens the pane and asks about the active session's last
 * failed command, with the terminal's last 40 lines.
 */
export function agentExplainError(this: Store): void {
  const s = activeSession.call(this)
  if (this.state.config.agentDock === 'hidden') this.setAgentDock(this.lastDock)
  else this.setFocus('agent')
  if (!s?.lastError) return note.call(this, 'No failed command to explain.')
  this.updateSession(s.id, { errorAsked: true })
  const first = s.lastError.message.split('\n')[0]
  this.agentSend(explainPrompt(s.lastError, this.terminalText(s.id, 40)), `Explain the last error: ${first}`)
}

/** Ctrl+Shift+A: open (at the last dock) and focus, focus, or close when it already has the focus. */
export function toggleAgent(this: Store): void {
  const dock = this.state.config.agentDock
  if (dock === 'hidden') this.setAgentDock(this.lastDock)
  else if (this.state.focus === 'agent') this.setAgentDock('hidden')
  else this.setFocus('agent')
}
