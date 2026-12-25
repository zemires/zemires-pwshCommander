// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { isLoopback, ownsLoop, visionKinds, type AgentConfig, type AgentProvider, type ExplainRequest, type ImagePart, type ToolCall } from '@shared/agent'
import type { Described } from '@shared/protocol'
import { itemProvider, joinPath, samePath, splitPath, UP } from '../lib/entries'
import { formatFileHead, formatFind, formatListing } from '../lib/agentTools'
import { EXPLAIN_TOOLS, explainToolStep } from '../lib/explainTools'
import {
  combinePrompt,
  DESCRIBE_PARALLEL,
  EXPLAIN_MAX_READ_BYTES,
  EXPLAIN_MAX_READS,
  partPrompt,
  readsProject,
  askMore,
  excludedBy,
  explainCacheKey,
  explainMarkdown,
  explainPrompt,
  explainRows,
  explainSavePath,
  explainTitle,
  inBatches,
  itemName,
  parseCached,
  sensitiveReason,
  sentText,
  summaryCacheKey,
  summaryItems,
  summaryPrompt,
  type CachedAnswer,
  type ExplainAnswer,
  type ExplainItem,
} from '../lib/explain'
import * as ps from '../lib/ps'
import { q } from '../lib/ps'
import type { Store } from './index'

/**
 * The explain viewer (#174, docs/design/specs/2026-12-18-explain-viewer-design.md): Ctrl+Shift+F3 shows what the
 * selected files are. The facts come from the bridge's `describe` op (Describe.cs), several at once; then the agent
 * explains each target in turn (AgentService.explain: the provider in use, no tools, apart from the chat), from the
 * cache when it has the answer.
 */

type Target = Pick<ExplainItem, 'path' | 'provider'>

/** The explanations of one open dialog: its token, the request in flight, whether Stop ended the run. */
export interface ExplainRunState {
  token: number
  controller: AbortController | null
  halted: boolean
}

const FACTS_ONLY = 'Facts only: F sends the file to the agent'

/** The `explain` action: the list popup's targets, else the panel's selection or cursor item (`..`: the folder). */
export function explain(this: Store): void {
  const l = this.state.list
  if (l) {
    const items = this.listPathTargets()
    if (items.length > 0) this.openExplain(items.map((it) => ({ path: it.p, provider: itemProvider(it.p, l.provider, this.shownArchives()) })))
    return
  }
  const p = this.panel()
  if (!p.path) return
  const names = this.targets()
  if (names.length === 0) return this.openExplain([{ path: p.path, provider: p.provider }])
  this.openExplain(names.map((n) => ({ path: joinPath(p.path, n), provider: p.provider })))
}

/** Opens the dialog for the targets and asks the bridge for each one's facts (at most DESCRIBE_PARALLEL at a time). */
export function openExplain(this: Store, targets: Target[]): void {
  const items: ExplainItem[] = targets.map((t) => ({ ...t, described: null, error: null, answer: null }))
  this.openDialog({ kind: 'explain', title: explainTitle(items.map((i) => i.path)), items })
  this.describeAll()
}

/** Changes one item of the open dialog, unless a newer run (another target, F5) has replaced this one. */
function patchItem(s: Store, token: number, index: number, change: Partial<ExplainItem>): void {
  const now = s.state.dialog
  if (token !== s.explainToken || now?.kind !== 'explain') return
  s.openDialog({ ...now, items: now.items.map((it, i) => (i === index ? { ...it, ...change } : it)) })
}

/**
 * (Re)describes every item of the open explain dialog, then has the agent explain them one after another. The shown
 * facts stay until the new ones arrive. `fresh` (F5): asks the model again instead of the cache.
 */
export function describeAll(this: Store, fresh = false): void {
  const d = this.state.dialog
  if (d?.kind !== 'explain') return
  this.explainStop()
  if (d.summary) this.openDialog({ ...d, summary: null })
  const token = ++this.explainToken
  this.explainRun = { token, controller: null, halted: false }
  const paths = d.items.map((i) => i.path)
  const providers = d.items.map((i) => i.provider)
  const maxBytes = this.state.config.agent.explainMaxBytes
  const vision = visionWanted(this, this.state.config.agent)
  const maxFiles = this.state.config.agent.explainMaxFiles
  const described = paths.map(() => {
    let done!: () => void
    const p = new Promise<void>((r) => (done = r))
    return { p, done }
  })
  void inBatches(paths.length, DESCRIBE_PARALLEL, async (i) => {
    try {
      // Images are made only for targets the model will see.
      const reply = await window.pc.request('describe', { path: paths[i], maxBytes, provider: providers[i], vision: vision && i < maxFiles })
      patchItem(this, token, i, { described: await withScriptCheck(reply), error: null })
    } catch (err) {
      patchItem(this, token, i, { error: (err as Error).message })
    } finally {
      described[i].done()
    }
  })
  void (async () => {
    for (let i = 0; i < paths.length; i++) {
      await described[i].p
      if (token !== this.explainToken) return
      if (this.explainRun?.halted) return
      if (i >= maxFiles) {
        patchItem(this, token, i, { answer: { state: 'off', text: '', note: `Not explained: at most ${maxFiles} files at a time (Settings → Agent → Explain)` } })
        continue
      }
      await this.explainItem(i, token, fresh)
    }
    if (token === this.explainToken && !this.explainRun?.halted) await this.explainOverall(token, fresh)
  })()
}

/** Whether images go to the model in use (§7.3): the setting, a provider kind that takes them, no earlier refusal. */
function visionWanted(s: Store, cfg: AgentConfig): boolean {
  const p = cfg.providers.find((x) => x.id === cfg.provider)
  return !!p && cfg.explainVision && visionKinds.includes(p.kind) && !s.explainNoVision.has(`${p.id}/${cfg.model}`)
}

/** An error that says the model takes no images (OpenAI, Anthropic, Ollama and compatible servers word it so). */
const refusesImages = (message: string): boolean => /image|vision|multi-?modal|content.?part/i.test(message)

/**
 * Several targets (design §1): once their explanations are done, one more call writes a short overall summary,
 * shown above them. From the cache when the same explanations were summarized before.
 */
export async function explainOverall(this: Store, token: number, fresh: boolean): Promise<void> {
  const dialog = this.state.dialog
  if (dialog?.kind !== 'explain' || token !== this.explainToken) return
  const items = summaryItems(dialog.items)
  if (items.length === 0) return
  const cfg = this.state.config.agent
  const p = cfg.providers.find((x) => x.id === cfg.provider)
  if (!p || !cfg.model || ownsLoop(p.kind) || this.explainFactsOnly) return
  const set = (summary: ExplainAnswer): void => {
    const now = this.state.dialog
    if (token === this.explainToken && now?.kind === 'explain') this.openDialog({ ...now, summary })
  }
  const prompt = summaryPrompt(items)
  const sent = `${items.length} explanations`
  const key = await summaryCacheKey(p.id, cfg.model, prompt).catch(() => null)
  if (!fresh && key) {
    const cached = parseCached(await window.pc.explainCacheGet(key).catch(() => null))
    if (token !== this.explainToken) return
    if (cached) {
      const { markdown, at, ...who } = cached
      return set({ state: 'done', text: markdown, ...who, cachedAt: at })
    }
  }
  const run = this.explainRun
  if (!run || run.token !== token || run.halted) return
  const controller = new AbortController()
  run.controller = controller
  let text = ''
  set({ state: 'running', text, sent, step: 'Summarizing' })
  try {
    const r = await window.pc.agentExplain(
      { prompt, maxCalls: 1 },
      (e) => {
        if (e.t === 'text') text += e.delta
        else if (e.t === 'reset') text = ''
        set({ state: 'running', text, sent, step: 'Summarizing' })
      },
      controller.signal,
    )
    const who = { provider: r.provider, kind: r.kind, model: r.model, sent, ...(r.usage ? { usage: r.usage } : {}) }
    set({ state: 'done', text: r.text, ...who })
    if (key && r.text.trim()) void window.pc.explainCachePut(key, { markdown: r.text, at: Date.now(), ...who } satisfies CachedAnswer).catch(() => undefined)
  } catch (err) {
    if (controller.signal.aborted) set({ state: 'stopped', text, sent })
    else set({ state: 'error', text, sent, note: (err as Error).message })
  } finally {
    if (run.controller === controller) run.controller = null
  }
}

/**
 * A PowerShell script's describe reply with the parser's and PSScriptAnalyzer's findings (the checkScript op) added
 * as a row and a list. The reply as it was when the check fails or the text was cut.
 */
async function withScriptCheck(d: Described): Promise<Described> {
  if (d.describer !== 'code' || !d.text || !/\.psm?1$/i.test(d.path)) return d
  const lines = Number((d.facts.rows.find((r) => r.label === 'Lines')?.value ?? '').replace(/\D/g, ''))
  if (lines && d.text.split('\n').length < lines) return d
  try {
    const r = await window.pc.request('checkScript', { script: d.text })
    const n = (k: number, what: string): string => `${k} ${what}${k === 1 ? '' : 's'}`
    const value = r.errors.length + r.warnings.length === 0 ? 'no findings' : `${n(r.errors.length, 'error')}, ${n(r.warnings.length, 'warning')}`
    const rows = [...d.facts.rows, { label: 'Script check', value: r.analyzer ? `${value} (PSScriptAnalyzer)` : `${value} (parser only)` }]
    const list = [...r.errors.map((e) => ({ ...e, kind: 'error' })), ...r.warnings.map((w) => ({ ...w, kind: 'warning' }))].slice(0, 20)
    const md = list.length ? `Script check:\n\n${list.map((i) => `- line ${i.line}: ${i.kind}${i.rule ? ` (${i.rule})` : ''}: ${i.message}`).join('\n')}` : ''
    return { ...d, facts: { ...d.facts, rows, ...(md ? { markdown: [d.facts.markdown, md].filter(Boolean).join('\n\n') } : {}) } }
  } catch {
    return d
  }
}

/**
 * The read tools of one explanation (design §4.1): inside the project only, excluded and secret-looking files
 * answered with their name, at most EXPLAIN_MAX_READS files and EXPLAIN_MAX_READ_BYTES together. `reads` gets the
 * files read, relative to the project.
 */
function explainToolRunner(d: Described, exclude: string[], reads: string[]): (call: ToolCall) => Promise<string> {
  const project = d.project!
  const base = splitPath(d.path)[0] || project
  let bytes = 0
  const rel = (p: string): string => (p.toLowerCase().startsWith(project.toLowerCase()) ? p.slice(project.length).replace(/^[\\/]+/, '') || '.' : p)
  return async (call) => {
    const step = explainToolStep(call, base, project)
    if (typeof step === 'string') return step
    try {
      if (step.op === 'list') return formatListing(await window.pc.request('list', { path: step.path }), step.max)
      if (step.op === 'find') return formatFind(await window.pc.request('find', step.args))
      const why = excludedBy(step.path, exclude)
      if (why) return `Error: ${rel(step.path)} is on the exclusion list (${why}): not read`
      if (reads.length >= EXPLAIN_MAX_READS) return `Error: at most ${EXPLAIN_MAX_READS} files may be read: answer with what you have`
      const left = EXPLAIN_MAX_READ_BYTES - bytes
      if (left <= 0) return 'Error: the reading budget is used up: answer with what you have'
      const h = await window.pc.request('read', { path: step.path, max: Math.min(step.maxBytes, left) })
      const secret = sensitiveReason(h.text ?? undefined)
      if (secret) return `Error: ${rel(step.path)} ${secret}: not shown`
      bytes += h.text?.length ?? 0
      reads.push(rel(step.path))
      return formatFileHead(h)
    } catch (err) {
      return `Error: ${(err as Error).message}`
    }
  }
}

/** A provider on this computer (Ollama, LM Studio): file content does not leave it, so no consent is asked. */
const isLocal = (p: AgentProvider): boolean => {
  try {
    return isLoopback(new URL(p.baseUrl))
  } catch {
    return false
  }
}

/** One target's explanation: the checks (provider, facts only, exclusions, consent), the cache, then the model. */
export async function explainItem(this: Store, index: number, token: number, fresh: boolean): Promise<void> {
  const dialog = this.state.dialog
  if (dialog?.kind !== 'explain' || token !== this.explainToken) return
  const d = dialog.items[index]?.described
  if (!d) return
  const set = (answer: ExplainAnswer): void => patchItem(this, token, index, { answer })
  const off = (note: string): void => set({ state: 'off', text: '', note })
  const cfg = this.state.config.agent
  const p = cfg.providers.find((x) => x.id === cfg.provider)
  if (!p || !cfg.model) return off('No agent provider: set one up in Settings → Agent')
  if (ownsLoop(p.kind)) return off(`Explain does not work with ${p.name} yet: choose another provider in Settings → Agent`)
  if (this.explainFactsOnly) return off(FACTS_ONLY)
  const excluded = excludedBy(d.path, cfg.explainExclude)
  if (excluded) return off(`Content not sent: matches the exclusion list (${excluded})`)
  const sensitive = sensitiveReason(d.text) ?? sensitiveReason(d.facts.markdown) ?? d.parts?.map((x) => sensitiveReason(x.text)).find(Boolean) ?? null
  if (sensitive) return off(`Content not sent: ${sensitive}`)
  if (!isLocal(p) && !this.state.config.agent.explainConsent.includes(p.id)) {
    const ok = await this.askExplainConsent(p)
    if (token !== this.explainToken || ok === null) return
    if (!ok) return off(FACTS_ONLY)
  }
  const images: ImagePart[] = visionWanted(this, cfg) ? (d.images ?? []) : []
  const noVision = `${p.id}/${cfg.model}`
  const prompt = explainPrompt(d, explainRows(d), images.length)
  const parts = d.parts?.map((x, i) => ({ title: x.title, prompt: partPrompt(d, i) }))
  const tools = readsProject(d)
  const sent = sentText(d, images.length)
  const whole = [prompt, ...(parts ?? []).map((x) => x.prompt), `calls ${cfg.explainMaxCalls}`, tools ? 'tools: read' : '', images.length ? `images ${images.length}` : ''].join('\n\n')
  const key = await explainCacheKey(d, p.id, cfg.model, whole).catch(() => null)
  if (!fresh && key) {
    const cached = parseCached(await window.pc.explainCacheGet(key).catch(() => null))
    if (token !== this.explainToken) return
    if (cached) {
      const { markdown, at, ...who } = cached
      return set({ state: 'done', text: markdown, ...who, cachedAt: at })
    }
  }
  const reads: string[] = []
  const req: ExplainRequest = {
    prompt,
    maxCalls: cfg.explainMaxCalls,
    ...(images.length ? { images } : {}),
    ...(parts?.length ? { parts, combine: (answers) => combinePrompt(prompt, answers) } : {}),
    ...(tools ? { tools: EXPLAIN_TOOLS, runTool: explainToolRunner(d, cfg.explainExclude, reads) } : {}),
  }
  const run = this.explainRun
  if (!run || run.token !== token || run.halted) return
  const controller = new AbortController()
  run.controller = controller
  let text = ''
  let step: string | undefined
  const running = (): void => set({ state: 'running', text, sent, ...(step ? { step } : {}), ...(reads.length ? { reads: [...reads] } : {}) })
  running()
  const onEvent = (e: Parameters<Parameters<typeof window.pc.agentExplain>[1]>[0]): void => {
    if (e.t === 'text') {
      text += e.delta
      step = undefined
    } else if (e.t === 'step') step = e.label
    else text = ''
    running()
  }
  let note: string | undefined
  let sentNow = sent
  try {
    let r
    try {
      r = await window.pc.agentExplain(req, onEvent, controller.signal)
    } catch (err) {
      // A model without vision: once more without the images, and none to it again this session (§7.3).
      if (!images.length || controller.signal.aborted || !refusesImages((err as Error).message)) throw err
      this.explainNoVision.add(noVision)
      note = `Images not sent: ${cfg.model} does not take them (${(err as Error).message.slice(0, 160)})`
      sentNow = sentText(d)
      text = ''
      reads.length = 0
      const plain = explainPrompt(d, explainRows(d))
      const again: ExplainRequest = { ...req, prompt: plain, ...(parts?.length ? { combine: (answers) => combinePrompt(plain, answers) } : {}) }
      delete again.images
      r = await window.pc.agentExplain(again, onEvent, controller.signal)
    }
    const who = {
      provider: r.provider,
      kind: r.kind,
      model: r.model,
      sent: sentNow,
      ...(note ? { note } : {}),
      ...(r.usage ? { usage: r.usage } : {}),
      ...(r.parts ? { parts: r.parts } : {}),
      ...(reads.length ? { reads } : {}),
    }
    set({ state: 'done', text: r.text, ...who })
    if (key && r.text.trim()) {
      const value: CachedAnswer = { markdown: r.text, at: Date.now(), ...who }
      void window.pc.explainCachePut(key, value).catch(() => undefined)
    }
  } catch (err) {
    if (controller.signal.aborted) set({ state: 'stopped', text, sent, ...(reads.length ? { reads } : {}) })
    else set({ state: 'error', text, sent, note: (err as Error).message })
  } finally {
    if (run.controller === controller) run.controller = null
  }
}

/** Whether an explanation is being written now. */
export function explainBusy(this: Store): boolean {
  return this.explainRun?.controller != null
}

/** Stops the running explanation and the ones after it (Esc while one streams); the text so far stays. */
export function explainStop(this: Store): void {
  const run = this.explainRun
  if (!run) return
  run.halted = true
  run.controller?.abort()
  this.explainConsentAnswer?.(null)
}

/**
 * Runs a command of a describer's `run` fence, which the user confirmed (RunBlock.tsx): the dialog closes and the
 * current terminal runs it as if typed, in the explained folder (the active panel follows).
 */
export function explainRunCommand(this: Store, command: string, dir: string): void {
  if (!this.state.ready) return this.flash('The terminal is not ready')
  this.explainClose()
  void this.run(ps.inFolderCmd(command, dir, samePath(this.shellLocation, dir)), { terminal: true })
}

/** Closes the dialog, stopping a running explanation first. */
export function explainClose(this: Store): void {
  this.explainStop()
  this.explainToken++
  this.openDialog(null)
}

/**
 * Asks once per provider before file content goes to it (design §7.1): shown in the dialog as a bar. Resolves true
 * for Continue (saved in agent.explainConsent), false for Facts only (this session), null when the run ends.
 */
export function askExplainConsent(this: Store, p: AgentProvider): Promise<boolean | null> {
  return new Promise((resolve) => {
    this.explainConsentAnswer = (ok) => {
      this.explainConsentAnswer = null
      const d = this.state.dialog
      if (d?.kind === 'explain' && d.consent) this.openDialog({ ...d, consent: null })
      resolve(ok)
    }
    const d = this.state.dialog
    if (d?.kind === 'explain') this.openDialog({ ...d, consent: { id: p.id, name: p.name, kb: Math.round(this.state.config.agent.explainMaxBytes / 1024) } })
    else this.explainConsentAnswer(null)
  })
}

/** The consent bar's answer: Continue (Alt+C) remembers the provider; Facts only (Alt+F) for this session. */
export function answerExplainConsent(this: Store, ok: boolean): void {
  const d = this.state.dialog
  const answer = this.explainConsentAnswer
  if (!answer) return
  if (ok && d?.kind === 'explain' && d.consent) {
    const agent = this.state.config.agent
    if (!agent.explainConsent.includes(d.consent.id)) void this.saveConfig({ agent: { ...agent, explainConsent: [...agent.explainConsent, d.consent.id] } })
  }
  if (!ok) this.explainFactsOnly = true
  answer(ok)
}

/** F (palette `explainFactsOnly`): only the facts for the rest of the session, or send again; reruns the dialog. */
export function toggleExplainFactsOnly(this: Store): void {
  this.explainFactsOnly = !this.explainFactsOnly
  this.flash(this.explainFactsOnly ? 'Explain: facts only for this session' : 'Explain: files go to the agent again')
  if (this.state.dialog?.kind === 'explain') this.describeAll()
}

/** Copy (Ctrl+C): the whole dialog as Markdown, facts and explanations. */
export function explainCopy(this: Store): void {
  const d = this.state.dialog
  if (d?.kind !== 'explain') return
  navigator.clipboard.writeText(explainMarkdown(d.items, d.summary)).then(
    () => this.flash('Explanation copied'),
    (err: Error) => this.flash(`Copy failed: ${err.message}`),
  )
}

/**
 * Save (Ctrl+S): `<name>.explain.md` next to the file (several in one folder: `explain.md` there), typed in the
 * session as `Set-Content`. An existing file is replaced only on a second Save (the button asks).
 */
export async function explainSave(this: Store): Promise<void> {
  const d = this.state.dialog
  if (d?.kind !== 'explain') return
  const path = explainSavePath(d.items)
  if (!path) return this.flash('Save: the files are not in one folder on disk')
  if (d.saveAsk !== path) {
    const exists = await window.pc.request('read', { path, max: 1 }).then(
      () => true,
      () => false,
    )
    const now = this.state.dialog
    if (exists && now?.kind === 'explain') {
      this.openDialog({ ...now, saveAsk: path })
      return
    }
  }
  const now = this.state.dialog
  if (now?.kind === 'explain' && now.saveAsk) this.openDialog({ ...now, saveAsk: null })
  if (await this.run(`Set-Content -LiteralPath ${q(path)} -Value ${q(explainMarkdown(d.items, d.summary))} -Encoding utf8`)) this.flash(`Saved ${itemName(path)}`)
}

/** Detach (Alt+F3): the explanation as a Markdown document in a viewer window. */
export function explainDetach(this: Store): void {
  const d = this.state.dialog
  if (d?.kind !== 'explain') return
  const text = explainMarkdown(d.items, d.summary)
  const name = `${d.items.length === 1 ? itemName(d.items[0].path) : 'explain'}.explain.md`
  this.openViewerWindow({
    title: `${d.title} (explained)`,
    provider: '',
    head: { path: name, size: text.length, truncated: false, binary: false, text },
    media: null,
    find: '',
    askMore: askMore(d.items, d.summary),
  })
}

/**
 * "Ask more in agent chat" (Ctrl+Enter, #174 §5): a running explanation stops (its text so far is kept), the dialog
 * closes and the explanation joins the agent's current conversation.
 */
export function explainAskMore(this: Store): void {
  const d = this.state.dialog
  if (d?.kind !== 'explain') return
  if (this.agentBusy()) return this.flash('The agent is busy: Stop it first (Ctrl+C in the agent pane)')
  // The streamed text so far is already in the items; stopping only ends the request.
  const a = askMore(d.items, d.summary)
  if (!a) return this.flash('Nothing explained yet')
  this.explainClose()
  this.agentAdoptExplain(a)
}

/**
 * PgUp/PgDn in the explain dialog: the previous/next item of the list popup or the panel, when one target is shown.
 * Folders are skipped unless a folder is shown.
 */
export function explainStep(this: Store, delta: 1 | -1): void {
  const d = this.state.dialog
  if (d?.kind !== 'explain' || d.items.length !== 1) return
  const folders = d.items[0].described?.kind === 'folder'
  const l = this.state.list
  if (l) {
    for (let i = l.cursor + delta; i >= 0 && i < l.items.length; i += delta) {
      const it = l.items[i]
      if (it.p && (folders || !it.d)) {
        this.setList({ cursor: i, selected: new Set() })
        this.openExplain([{ path: it.p, provider: itemProvider(it.p, l.provider, this.shownArchives()) }])
        return
      }
    }
    return
  }
  const side = this.state.active
  const p = this.state[side]
  for (let i = p.cursor + delta; i >= 0 && i < p.entries.length; i += delta) {
    const e = p.entries[i]
    if (e !== UP && (folders || !e.d)) {
      this.setPanel(side, { cursor: i })
      this.openExplain([{ path: joinPath(p.path, e.n), provider: p.provider }])
      return
    }
  }
}
