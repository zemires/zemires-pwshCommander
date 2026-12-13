import { AGENT_LIMITS, type AgentDock, type AgentEvent } from '@shared/agent'
import { AGENT_HELP, addEntry, agentContext, emptyAgentView, parseSlash, reduceAgent } from '../lib/agent'
import { UP } from '../lib/entries'
import { other } from './types'
import type { Store } from './index'

/** The agent pane: chat with the configured model (main runs it), docking, model and provider choice. */

export function initAgent(this: Store): void {
  window.pc.onAgent((e) => this.onAgentEvent(e))
}

export function onAgentEvent(this: Store, e: AgentEvent): void {
  // No tools are offered yet: answer at once so the run never waits (Phase 3 runs them).
  if (e.t === 'tool') window.pc.agentToolResult(e.call.id, 'Tool not available yet.')
  this.set({ agent: reduceAgent(this.state.agent, e) })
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

export function agentSend(this: Store, text: string): void {
  const t = text.trim()
  if (!t) return
  const slash = parseSlash(t)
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
        return note.call(this, '/explain comes with the next version.')
      default:
        return note.call(this, `Unknown command /${slash.arg}. ${AGENT_HELP.split('\n')[3]}`)
    }
  }
  if (this.state.agent.state === 'thinking' || this.state.agent.state === 'tool' || this.state.agent.state === 'approval') {
    return note.call(this, 'Still working on the last message: Stop it first (Ctrl+C).')
  }
  this.set({ agent: { ...addEntry(this.state.agent, 'user', t), state: 'thinking', step: 0, detail: '' } })
  window.pc.agentSend(t, this.agentContextText()).catch((e: Error) => {
    this.set({ agent: { ...addEntry(this.state.agent, 'error', e.message), state: 'error' } })
  })
}

export function agentCancel(this: Store): void {
  window.pc.agentCancel()
}

export function agentReset(this: Store): void {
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

/** Ctrl+Shift+A: open (at the last dock) and focus, focus, or close when it already has the focus. */
export function toggleAgent(this: Store): void {
  const dock = this.state.config.agentDock
  if (dock === 'hidden') this.setAgentDock(this.lastDock)
  else if (this.state.focus === 'agent') this.setAgentDock('hidden')
  else this.setFocus('agent')
}
