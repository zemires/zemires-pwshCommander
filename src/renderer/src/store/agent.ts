// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { AGENT_LIMITS, type AgentDock, type AgentEvent, type ToolCall } from '@shared/agent'
import { AGENT_HELP, addEntry, agentContext, emptyAgentView, explainPrompt, ipcError, parseSlash, reduceAgent, terminalTail, toolSummary } from '../lib/agent'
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
import {
  addCard,
  argsObject,
  buildChange,
  cancelCards,
  checkEdited,
  mergeTags,
  formatRunResult,
  isChangeTool,
  isPanelTool,
  issueText,
  parseChangeArgs,
  parsePanelArgs,
  riskTags,
  settleCard,
  type Card,
  type Change,
  type PanelArgs,
} from '../lib/agentChanges'
import { samePath, UP } from '../lib/entries'
import { ACTION_TITLES } from './actions'
import type { CardDecision } from './core'
import type { AskMore } from '@shared/agent'
import { other, type SessionInfo } from './types'
import type { Store } from './index'

/** The agent pane: chat with the configured model (main runs it), docking, model and provider choice. */

export function initAgent(this: Store): void {
  window.pc.onAgent((e) => this.onAgentEvent(e))
  // A detached explanation's "Ask more in agent chat" (#174 §6).
  window.pc.onViewerAskMore((a) => void this.agentAdoptExplain(a))
}

export function onAgentEvent(this: Store, e: AgentEvent): void {
  let agent = reduceAgent(this.state.agent, e)
  // Main reports "tool" while it waits for the result; a card waiting for the user stays "waiting for you".
  if (e.t === 'state' && e.state === 'tool' && this.cardWaiters.size) agent = { ...agent, state: 'approval', detail: '' }
  this.set({ agent })
  if (e.t === 'tool') void this.runAgentTool(e.call)
}

/**
 * Runs a tool call and sends its result; read-only tools run at once. A failure goes back to the model as
 * "Error: …". A result from an earlier conversation or message (agentGen changed) is dropped.
 */
export async function runAgentTool(this: Store, call: ToolCall): Promise<void> {
  if (isChangeTool(call.name)) return this.runChange(call)
  const gen = this.agentGen
  let result: string
  let summary: string
  try {
    const args = isPanelTool(call.name) ? parsePanelArgs(call.name, argsObject(call.args)) : parseToolArgs(call.name, call.args)
    ;[result, summary] = await toolResult.call(this, args)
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
async function toolResult(this: Store, a: ToolArgs | PanelArgs): Promise<[string, string]> {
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
      return [formatFileHead(h), h.binary ? 'binary' : h.size < 0 ? 'size not known' : `${h.size} bytes`]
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
    case 'navigate': {
      const side = a.side === 'other' ? other(this.state.active) : this.state.active
      const p = path(a.path)
      if (!(await this.load(side, p, { cd: side === this.state.active }))) throw new Error(`could not open ${p}`)
      return [`The ${a.side} panel shows ${this.state[side].path}.`, this.state[side].path]
    }
    case 'select_items': {
      const side = a.side === 'other' ? other(this.state.active) : this.state.active
      const items = a.paths.map((p) => splitPath(path(p)))
      const dir = items[0].dir
      if (!items.every((i) => samePath(i.dir, dir))) throw new Error('select_items: all items must be in one folder')
      const names = items.map((i) => i.name)
      if (!samePath(this.state[side].path, dir) && !(await this.load(side, dir, { cd: side === this.state.active, focusName: names[0] }))) {
        throw new Error(`could not open ${dir}`)
      }
      this.selectNames(side, names, a.add)
      const selected = new Set([...this.state[side].selected].map((n) => n.toLowerCase()))
      const missing = names.filter((n) => !selected.has(n.toLowerCase()))
      const text = `${count(selected.size, 'item')} selected in ${this.state[side].path} (the ${a.side} panel).`
      return [missing.length ? `${text} Not found: ${missing.join(', ')}` : text, `${selected.size} selected`]
    }
  }
}

/** A path's folder and name (C:\a → C:\ and a). */
function splitPath(p: string): { dir: string; name: string } {
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'))
  let dir = i < 0 ? '' : t.slice(0, i)
  if (/^[A-Za-z]:$|^\w+:$/.test(dir)) dir += '\\'
  return { dir, name: t.slice(i + 1) }
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function cardOf(this: Store, callId: string): Card | undefined {
  return this.state.agent.entries.findLast((e) => e.callId === callId)?.card
}

function settle(this: Store, callId: string, patch: Partial<Card>): void {
  this.set({ agent: settleCard(this.state.agent, callId, patch) })
}

/**
 * A changing tool: builds its command, checks a model's script (parse errors and analyzer errors go back to the
 * model, no card), shows the card and waits for the user (unless changes are allowed for this chat), then types
 * the command into the active session and reports success and the terminal's output.
 */
export async function runChange(this: Store, call: ToolCall): Promise<void> {
  const gen = this.agentGen
  const reply = (result: string, summary: string): void => {
    if (gen !== this.agentGen) return
    window.pc.agentToolResult(call.id, result)
    this.set({ agent: toolSummary(this.state.agent, call.id, summary) })
  }
  let change: Change
  // A library script (save_script, run_script, run_command with saveAs): its path, and whether it exists.
  let info: { path: string; exists: boolean; text: string | null } | null = null
  try {
    const base = this.state[this.state.active].path
    const args = parseChangeArgs(call.name, argsObject(call.args))
    const name = args.name === 'run_script' ? args.script : args.name === 'save_script' ? args.saveAs.name : args.name === 'run_command' ? args.saveAs?.name : undefined
    if (name) {
      info = await window.pc.agentScriptInfo(name)
      if (gen !== this.agentGen) return
      if (args.name === 'run_script' && !info.exists) throw new Error(`No saved script is named ${name}: see Saved scripts.`)
    }
    const path = info?.path ?? ''
    change = buildChange(args, (p) => resolveToolPath(p, base), () => path)
  } catch (e) {
    return reply(`Error: ${ipcError(e)}`, 'failed')
  }
  let warnings: string[] = []
  let astTags: string[] = []
  if (change.check) {
    // Without the check (the op failed) the card still shows: the user reads the script anyway.
    const r = await window.pc.request('checkScript', { script: change.script }).catch(() => null)
    if (gen !== this.agentGen) return
    if (r?.errors.length) {
      return reply(`Error: the script was not run. Fix these problems and call run_command again:\n${r.errors.map(issueText).join('\n')}`, 'not run: problems')
    }
    warnings = r?.warnings.map(issueText) ?? []
    astTags = r?.tags ?? []
    if (change.runLine) {
      const l = await window.pc.request('checkScript', { script: change.runLine }).catch(() => null)
      if (gen !== this.agentGen) return
      if (l?.errors.length) return reply(`Error: nothing was saved or run: the arguments do not parse:\n${l.errors.map(issueText).join('\n')}`, 'not run: problems')
    }
  }
  const body = call.name === 'run_script' ? (info?.text ?? '') : ''
  const tags = mergeTags(riskTags(`\n${body}`, [this.state.left.path, this.state.right.path]), astTags)
  if (change.save && info?.exists) tags.push('replaces a saved script')
  const card: Card = {
    title: change.title,
    script: change.script,
    rows: change.rows,
    tags,
    warnings,
    errors: [],
    job: change.job,
    check: change.check,
    status: 'pending',
    session: this.state.activeSession,
    where: shellDir.call(this),
    save: change.save ? { name: change.save.name, path: change.save.path, replaces: !!info?.exists } : undefined,
    runLine: change.runLine ?? undefined,
    saveOnly: !change.runs || undefined,
    body: body || undefined,
  }
  let d: CardDecision
  if (this.state.agentAllowChanges) {
    this.set({ agent: addCard(this.state.agent, call.id, { ...card, status: 'running' }) })
    d = { kind: 'run', script: change.script, job: false }
  } else {
    this.set({ agent: { ...addCard(this.state.agent, call.id, card), state: 'approval', detail: '' } })
    d = await new Promise<CardDecision>((resolve) => this.cardWaiters.set(call.id, resolve))
    this.cardWaiters.delete(call.id)
  }
  if (gen !== this.agentGen || d.kind === 'cancel') return
  if (d.kind === 'decline') {
    settle.call(this, call.id, { status: 'declined', note: d.reason })
    return reply(
      `The user declined this change${d.reason ? `: ${d.reason}` : '.'} Do not run it again unchanged: ask what they want, or propose something else.`,
      'declined',
    )
  }
  const asJob = d.job && change.job !== null
  const edited = d.script !== change.script
  const start = this.startNow()
  // A command runs in the terminal: the user says when this one may (before anything is saved).
  const target = await this.whenFree(asJob ? (change.job as string) : (change.runLine ?? d.script), { agent: true, ask: change.runs })
  if (gen !== this.agentGen) return
  if (!target) {
    settle.call(this, call.id, { status: 'declined', note: 'the terminal was busy' })
    return reply('The user declined this change: another command is running in the terminal. Ask what they want before you try it again.', 'declined')
  }
  let saved = ''
  if (change.save) {
    try {
      saved = await window.pc.agentScriptSave(change.save.name, change.save.description, d.script)
    } catch (e) {
      settle.call(this, call.id, { status: 'failed', note: ipcError(e) })
      return reply(`Error: the script was not saved (nothing ran): ${ipcError(e)}`, 'failed')
    }
    if (gen !== this.agentGen) return
    const what = `Saved as ${saved} and listed in scripts.md.`
    if (!change.runs) {
      settle.call(this, call.id, { status: 'ran', script: d.script, note: 'saved' })
      return reply(edited ? `The user edited the script before saving it:\n${d.script}\n${what}` : what, 'saved')
    }
  }
  const script = asJob ? (change.job as string) : (change.runLine ?? d.script)
  this.set({ agent: { ...settleCard(this.state.agent, call.id, { status: 'running', script: asJob ? change.script : d.script, errors: [] }), state: 'tool', detail: call.name } })
  const read = this.terminalReaders.get(target.session)?.mark()
  let r: { success?: boolean; denied?: boolean } | null
  try {
    r = await this.begin(target, start, (args) => window.pc.request('run', { script, kind: 'typed', ...args }, target.late ? target.session : undefined))
  } catch (e) {
    settle.call(this, call.id, { status: 'failed', note: (e as Error).message })
    return reply(`Error: ${(e as Error).message}`, 'failed')
  }
  // The output reaches the terminal just after the prompt that answers the request.
  await delay(200)
  const lines = read ? read() : null
  const success = r?.success !== false
  const denied = !!r?.denied
  settle.call(this, call.id, { status: success ? 'ran' : 'failed', note: denied ? 'access denied' : asJob ? 'started as a job' : undefined })
  let result = formatRunResult({ script: d.script, success, denied, output: lines ? lines.join('\n') : null, edited: !asJob && edited })
  if (saved) result = `Saved as ${saved} and listed in scripts.md, then ran: ${script}\n${result}`
  if (asJob) result = `Started as a background job (Start-PcJob): the jobs list shows its progress; this only says whether it started.\n${result}`
  reply(result, success ? (asJob ? 'started as job' : 'ran') : denied ? 'access denied' : 'failed')
}

/**
 * The card's Run (or Run as job). An edited script is checked first: parse errors show on the card and keep it
 * open; analyzer findings become warnings.
 */
export async function cardRun(this: Store, callId: string, edited?: string, job = false): Promise<void> {
  const waiter = this.cardWaiters.get(callId)
  const card = cardOf.call(this, callId)
  if (!waiter || !card || card.status === 'checking') return
  // A command from the model may use relative paths and $sel: it runs only where it was prepared.
  if (card.check && !card.saveOnly && (this.state.activeSession !== card.session || !samePath(shellDir.call(this), card.where))) {
    const tab = this.state.sessions.length > 1 ? ' in its terminal tab' : ''
    return settle.call(this, callId, { blocked: `Prepared for ${card.where}${tab}: go back there to run it, or Dismiss it.` })
  }
  let script = card.script
  if (edited !== undefined && edited.trim() !== card.script.trim()) {
    const e = checkEdited(edited)
    if (e.error) return settle.call(this, callId, { errors: [e.error], draft: edited, blocked: undefined })
    const token = (this.cardChecks.get(callId) ?? 0) + 1
    this.cardChecks.set(callId, token)
    settle.call(this, callId, { status: 'checking', draft: edited, errors: [], blocked: undefined })
    const r = await window.pc.request('checkScript', { script: e.script }).catch(() => null)
    // Undo edit, Dismiss, Stop or another check meanwhile: this result is void.
    if (this.cardWaiters.get(callId) !== waiter || this.cardChecks.get(callId) !== token) return
    const issues = [...(r?.errors ?? []), ...(r?.warnings ?? [])]
    const parse = issues.filter((i) => !i.rule)
    if (!r || parse.length) {
      return settle.call(this, callId, { status: 'editing', errors: r ? parse.map(issueText) : ['The command could not be checked: run the original, or Dismiss.'] })
    }
    const tags = mergeTags(riskTags(e.script, [this.state.left.path, this.state.right.path]), r.tags)
    settle.call(this, callId, { warnings: issues.filter((i) => i.rule).map(issueText), errors: [], tags })
    script = e.script
  }
  settle.call(this, callId, { blocked: undefined })
  waiter({ kind: 'run', script, job })
}

/** The folder commands run in: the active session's location, else the active panel's. */
function shellDir(this: Store): string {
  return this.shellLocation || this.state[this.state.active].path
}

/** Edit opens the script in a box (true); Esc or Undo edit goes back to the card's script (false). */
export function cardEdit(this: Store, callId: string, on = true): void {
  if (!this.cardWaiters.has(callId)) return
  this.cardChecks.set(callId, (this.cardChecks.get(callId) ?? 0) + 1)
  settle.call(this, callId, on ? { status: 'editing', errors: [] } : { status: 'pending', errors: [], draft: undefined })
}

export function cardDecline(this: Store, callId: string, reason = ''): void {
  this.cardChecks.set(callId, (this.cardChecks.get(callId) ?? 0) + 1)
  this.cardWaiters.get(callId)?.({ kind: 'decline', reason })
}

export function setAgentAllowChanges(this: Store, on: boolean): void {
  this.set({ agentAllowChanges: on })
}

/** Stop, /clear: cards still waiting are cancelled and run nothing. */
function cancelPendingCards(this: Store): void {
  for (const w of this.cardWaiters.values()) w({ kind: 'cancel' })
  this.cardWaiters.clear()
  this.dropAgentAsks()
  this.set({ agent: cancelCards(this.state.agent) })
}

function activeSession(this: Store): SessionInfo | undefined {
  return this.state.sessions.find((s) => s.id === this.state.activeSession)
}

/** A session's last terminal lines as text (empty when its terminal is not shown yet). */
export function terminalText(this: Store, id: number, lines: number): string {
  return terminalTail(this.terminalReaders.get(id)?.lines() ?? [], lines)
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
    window.pc.agentSetCaps(capsFrom(c || '(not available)', this.state.keysDef?.commands ?? [], ACTION_TITLES, activeSession.call(this)?.plugins ?? []))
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
  // A message while a card waits declines it, with the message as the reason the model reads.
  if (this.cardWaiters.size) {
    this.set({ agent: addEntry(this.state.agent, 'user', shown ?? t) })
    for (const id of [...this.cardWaiters.keys()]) this.cardDecline(id, shown ?? t)
    return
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
  cancelPendingCards.call(this)
  // A change still being checked (no card yet) must not show up, or run, after Stop.
  this.agentGen++
  // Still waiting to be sent: main has no run to stop, so the message is dropped here.
  if (this.agentWaiting) {
    this.agentWaiting = false
    this.set({ agent: { ...this.state.agent, state: 'idle', step: 0, detail: '', streaming: false } })
    return
  }
  window.pc.agentCancel()
}

export function agentReset(this: Store): void {
  cancelPendingCards.call(this)
  this.agentGen++
  this.agentWaiting = false
  window.pc.agentReset()
  this.set({ agent: emptyAgentView(), agentAllowChanges: false })
}

/** Shows the pane at a dock (focused), or hides it (the panels get the focus). */
export function setAgentDock(this: Store, dock: AgentDock): void {
  if (dock !== 'hidden') this.lastDock = dock
  this.set({ config: { ...this.state.config, agentDock: dock } })
  this.setFocus(dock === 'hidden' ? 'panel' : 'agent')
  // Only a dock is saved: whether the pane is open at start is Settings → Agent "Show agent on startup".
  if (dock !== 'hidden') void window.pc.saveConfig({ agentDock: dock }).catch(() => undefined)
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

/**
 * A prompt from keys.ps1 (Set-PcKey / Add-PcMenuItem -Prompt, Add-PcPrompt): opens the pane and sends it, as
 * typed; the agent sees the selection and the panels in the turn's context. With edit, it waits in the input.
 */
export function agentPrompt(this: Store, text: string, edit = false): void {
  if (this.state.config.agentDock === 'hidden') this.setAgentDock(this.lastDock)
  else this.setFocus('agent')
  if (edit) return this.set({ agentDraft: { text, n: (this.state.agentDraft?.n ?? 0) + 1 } })
  this.agentSend(text)
}

/** Whether the agent is working on a message (the explain viewer's "Ask more" waits for it). */
export function agentBusy(this: Store): boolean {
  const s = this.state.agent.state
  return this.agentWaiting || s === 'thinking' || s === 'tool' || s === 'approval'
}

/**
 * "Ask more in agent chat" (#174 §5): opens the pane, adds the explanation to the current conversation (the
 * transcript and the history, no model call) and leaves the input empty and focused. False when the agent is busy.
 */
export function agentAdoptExplain(this: Store, a: AskMore): boolean {
  if (this.agentBusy()) {
    this.flash('The agent is busy: Stop it first (Ctrl+C in the agent pane)')
    return false
  }
  if (this.state.config.agentDock === 'hidden') this.setAgentDock(this.lastDock)
  else this.setFocus('agent')
  const v = addEntry(this.state.agent, 'user', a.shown)
  this.set({ agent: { ...v, entries: [...v.entries, { ...addEntry(v, 'assistant', a.assistant).entries.at(-1)!, fold: true }] } })
  window.pc.agentAdopt(a.user, a.assistant).catch((e: Error) => {
    this.set({ agent: { ...addEntry(this.state.agent, 'error', e.message), state: 'error' } })
  })
  return true
}

/** Ctrl+Shift+A: open (at the last dock) and focus, focus, or close when it already has the focus. */
export function toggleAgent(this: Store): void {
  const dock = this.state.config.agentDock
  if (dock === 'hidden') this.setAgentDock(this.lastDock)
  else if (this.state.focus === 'agent') this.setAgentDock('hidden')
  else this.setFocus('agent')
}
