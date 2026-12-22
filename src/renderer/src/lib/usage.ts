// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The disk usage view (#33): the walk's data for the shown folder, sorting by size, bars and percentages. Pure, so it
// is unit-tested; store/usage.ts talks to the bridge.
import type { Entry, UsageEvent, UsageLevel, UsageNode } from '@shared/protocol'
import { formatSize, samePath, UP, type SortKey, type SortSpec } from './entries'

/** One folder of the walk as the panel shows it: its subfolders by name and its files read again. */
export interface UsageLevelView {
  path: string
  node: UsageNode
  dirs: ReadonlyMap<string, UsageNode>
  /** Size on disk and length by lower-case name; null when the files were not read with this level. */
  files: ReadonlyMap<string, { size: number; length: number }> | null
}

/** A panel's disk usage: its walk, the walk's progress and the shown folder. */
export interface UsageState {
  /** The bridge's walk; null while it starts. */
  walk: number | null
  /** The folder walked. */
  root: string
  ev: UsageEvent | null
  level: UsageLevelView | null
  /** The view's own sort: by size, largest first, unless a header was clicked. */
  sort: SortSpec
}

export const USAGE_SORT: SortSpec = { key: 'size', desc: true }

/** A header click: name ascending or size descending first, the same column again reversed. */
export function nextUsageSort(current: SortSpec, key: SortKey): SortSpec {
  const k: SortKey = key === 'name' ? 'name' : 'size'
  return { key: k, desc: current.key === k ? !current.desc : k === 'size' }
}

export function newUsage(root: string): UsageState {
  return { walk: null, root, ev: null, level: null, sort: USAGE_SORT }
}

/** Whether a path is the root or inside it. */
export function insideRoot(root: string, path: string): boolean {
  if (samePath(root, path)) return true
  const r = root.replace(/[\\/]+$/, '').toLowerCase() + '\\'
  return path.toLowerCase().startsWith(r)
}

/** A level reply as the view keeps it; files of the previous view of the same folder stay when none were read. */
export function levelView(reply: UsageLevel, prev: UsageLevelView | null): UsageLevelView | null {
  if (!reply.inside || !reply.node) return null
  const dirs = new Map((reply.dirs ?? []).map((d) => [d.n.toLowerCase(), d]))
  const files = reply.files
    ? new Map(reply.files.map((f) => [f.n.toLowerCase(), { size: f.size, length: f.length }]))
    : prev && samePath(prev.path, reply.path)
      ? prev.files
      : null
  return { path: reply.path, node: reply.node, dirs, files }
}

/** An item's numbers in the view: size on disk (null: not known yet), length, counts, whether it is complete. */
export interface UsageCell {
  size: number | null
  length: number | null
  files: number | null
  folders: number | null
  inaccessible: number
  /** A folder still being counted. */
  counting: boolean
}

export function usageCell(e: Entry, level: UsageLevelView | null): UsageCell {
  const none: UsageCell = { size: null, length: null, files: null, folders: null, inaccessible: 0, counting: false }
  if (e === UP || !level) return none
  if (e.d) {
    const d = level.dirs.get(e.n.toLowerCase())
    if (!d) return { ...none, counting: !level.node.done }
    return { size: d.size, length: d.length, files: d.files, folders: d.folders, inaccessible: d.inaccessible, counting: !d.done }
  }
  const f = level.files?.get(e.n.toLowerCase())
  return { ...none, size: f?.size ?? null, length: f?.length ?? e.s }
}

/** The sort key's size of an item: size on disk, else its length (a file not read yet), else -1. */
function sizeOf(e: Entry, level: UsageLevelView | null): number {
  const c = usageCell(e, level)
  return c.size ?? (e.d ? -1 : e.s)
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * The view's order: files and folders mixed (as WinDirStat and TreeSize show them), by size on disk unless sorted by
 * name; equal sizes by name. Hidden items are left out unless shown.
 */
export function sortUsage(items: Entry[], level: UsageLevelView | null, sort: SortSpec, showHidden: boolean): Entry[] {
  const list = showHidden ? items.slice() : items.filter((e) => !e.a.includes('h'))
  const dir = sort.desc ? -1 : 1
  const sizes = new Map(list.map((e) => [e, sizeOf(e, level)]))
  list.sort((a, b) => {
    const byName = collator.compare(a.n, b.n)
    if (sort.key === 'name') return byName * dir
    const c = sizes.get(a)! - sizes.get(b)!
    return c === 0 ? byName : c * dir
  })
  return list
}

/** The largest item of the shown entries (the bars' 100 %). */
export function largest(entries: readonly Entry[], level: UsageLevelView | null): number {
  let max = 0
  for (const e of entries) {
    const s = usageCell(e, level).size
    if (s !== null && s > max) max = s
  }
  return max
}

/** A share of the shown folder: "61 %", "0.4 %", "< 0.1 %", "" when unknown. */
export function percentText(size: number | null, total: number): string {
  if (size === null || total <= 0) return ''
  const p = (100 * size) / total
  if (p === 0) return '0 %'
  if (p < 0.1) return '< 0.1 %'
  return `${p < 10 ? p.toFixed(1) : Math.round(p)} %`
}

/** The bar's width, 0–1, relative to the largest sibling. */
export function barShare(size: number | null, max: number): number {
  if (size === null || max <= 0) return 0
  return Math.min(1, Math.max(0, size / max))
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const count = (n: number): string => n.toLocaleString('en-US').replace(/,/g, ' ')

/** "1.2 GB", "512 B". */
export function bytesText(n: number): string {
  return n < 1024 ? `${n} B` : `${formatSize(n)}B`
}

/** The header's progress: counting, stopped or done, with the totals so far. */
export function progressText(ev: UsageEvent | null): string {
  if (!ev) return 'Counting…'
  const what = `${count(ev.files)} files, ${count(ev.folders)} folders, ${bytesText(ev.size)}`
  if (ev.stopped) return `Stopped: ${what}`
  if (!ev.done) return `Counting… ${what} · ${duration(ev.ms)}`
  return `${what} in ${duration(ev.ms)}${ev.running ? ' · updating…' : ''}`
}

/** A row's tooltip: both sizes and the counts. */
export function cellTitle(c: UsageCell): string | undefined {
  if (c.size === null && c.length === null) return undefined
  const lines: string[] = []
  if (c.size !== null) lines.push(`Size on disk: ${count(c.size)} bytes`)
  if (c.length !== null) lines.push(`Size: ${count(c.length)} bytes`)
  if (c.files !== null) lines.push(`${count(c.files)} files, ${count(c.folders ?? 0)} folders`)
  if (c.inaccessible > 0) lines.push(`${count(c.inaccessible)} folders could not be read`)
  if (c.counting) lines.push('Still counting')
  return lines.join('\n')
}
