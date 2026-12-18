import { itemProvider, joinPath, UP } from '../lib/entries'
import { DESCRIBE_PARALLEL, EXPLAIN_MAX_BYTES, explainTitle, inBatches, type ExplainItem } from '../lib/explain'
import type { Store } from './index'

/**
 * The explain viewer (#174, docs/design/specs/2026-12-18-explain-viewer-design.md): Ctrl+Shift+F3 shows what the
 * selected files are. The facts come from the bridge's `describe` op (Describe.cs), several at once.
 */

type Target = Pick<ExplainItem, 'path' | 'provider'>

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
  const items: ExplainItem[] = targets.map((t) => ({ ...t, described: null, error: null }))
  this.openDialog({ kind: 'explain', title: explainTitle(items.map((i) => i.path)), items })
  this.describeAll()
}

/** (Re)describes every item of the open explain dialog; the shown facts stay until the new ones arrive. */
export function describeAll(this: Store): void {
  const d = this.state.dialog
  if (d?.kind !== 'explain') return
  const token = ++this.explainToken
  const paths = d.items.map((i) => i.path)
  const patch = (index: number, change: Partial<ExplainItem>): void => {
    const now = this.state.dialog
    if (token !== this.explainToken || now?.kind !== 'explain') return
    this.openDialog({ ...now, items: now.items.map((it, i) => (i === index ? { ...it, ...change } : it)) })
  }
  void inBatches(paths.length, DESCRIBE_PARALLEL, async (i) => {
    try {
      const described = await window.pc.request('describe', { path: paths[i], maxBytes: EXPLAIN_MAX_BYTES })
      patch(i, { described, error: null })
    } catch (err) {
      patch(i, { error: (err as Error).message })
    }
  })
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
