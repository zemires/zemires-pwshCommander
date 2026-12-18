import { isLoopback, ownsLoop, type AgentProvider } from '@shared/agent'
import { itemProvider, joinPath, UP } from '../lib/entries'
import {
  DESCRIBE_PARALLEL,
  askMore,
  EXPLAIN_MAX_FILES,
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
  type CachedAnswer,
  type ExplainAnswer,
  type ExplainItem,
} from '../lib/explain'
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
    if (items.length > 0) this.openExplain(items.map((it) => ({ path: it.p, provider: itemProvider(it.p, l.provider) })))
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
  const token = ++this.explainToken
  this.explainRun = { token, controller: null, halted: false }
  const paths = d.items.map((i) => i.path)
  const providers = d.items.map((i) => i.provider)
  const maxBytes = this.state.config.agent.explainMaxBytes
  const described = paths.map(() => {
    let done!: () => void
    const p = new Promise<void>((r) => (done = r))
    return { p, done }
  })
  void inBatches(paths.length, DESCRIBE_PARALLEL, async (i) => {
    try {
      const reply = await window.pc.request('describe', { path: paths[i], maxBytes, provider: providers[i] })
      patchItem(this, token, i, { described: reply, error: null })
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
      if (i >= EXPLAIN_MAX_FILES) {
        patchItem(this, token, i, { answer: { state: 'off', text: '', note: `Not explained: at most ${EXPLAIN_MAX_FILES} files at a time` } })
        continue
      }
      await this.explainItem(i, token, fresh)
    }
  })()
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
  const sensitive = sensitiveReason(d.text)
  if (sensitive) return off(`Content not sent: ${sensitive}`)
  if (!isLocal(p) && !this.state.config.agent.explainConsent.includes(p.id)) {
    const ok = await this.askExplainConsent(p)
    if (token !== this.explainToken || ok === null) return
    if (!ok) return off(FACTS_ONLY)
  }
  const prompt = explainPrompt(d, explainRows(d))
  const sent = sentText(d)
  const key = await explainCacheKey(d, p.id, cfg.model, prompt).catch(() => null)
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
  set({ state: 'running', text, sent })
  try {
    const r = await window.pc.agentExplain(
      prompt,
      (delta) => {
        text += delta
        set({ state: 'running', text, sent })
      },
      controller.signal,
    )
    const who = { provider: r.provider, kind: r.kind, model: r.model, sent, ...(r.usage ? { usage: r.usage } : {}) }
    set({ state: 'done', text: r.text, ...who })
    if (key && r.text.trim()) {
      const value: CachedAnswer = { markdown: r.text, at: Date.now(), ...who }
      void window.pc.explainCachePut(key, value).catch(() => undefined)
    }
  } catch (err) {
    if (controller.signal.aborted) set({ state: 'stopped', text, sent })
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
  navigator.clipboard.writeText(explainMarkdown(d.items)).then(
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
  if (await this.run(`Set-Content -LiteralPath ${q(path)} -Value ${q(explainMarkdown(d.items))} -Encoding utf8`)) this.flash(`Saved ${itemName(path)}`)
}

/** Detach (Alt+F3): the explanation as a Markdown document in a viewer window. */
export function explainDetach(this: Store): void {
  const d = this.state.dialog
  if (d?.kind !== 'explain') return
  const text = explainMarkdown(d.items)
  const name = `${d.items.length === 1 ? itemName(d.items[0].path) : 'explain'}.explain.md`
  this.openViewerWindow({
    title: `${d.title} (explained)`,
    provider: '',
    head: { path: name, size: text.length, truncated: false, binary: false, text },
    media: null,
    find: '',
    askMore: askMore(d.items),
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
  const a = askMore(d.items)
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
        this.openExplain([{ path: it.p, provider: itemProvider(it.p, l.provider) }])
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
