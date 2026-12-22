// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { UsageEvent } from '@shared/protocol'
import { UP } from '../lib/entries'
import { insideRoot, levelView, newUsage, nextUsageSort, type UsageState } from '../lib/usage'
import type { SortKey } from '../lib/entries'
import type { Side } from './types'
import type { Store } from './index'

/**
 * The disk usage view (#33, docs/design/specs/2026-12-19-disk-usage-design.md): the bridge walks the panel's folder
 * tree once (the `usage` op) and the panel asks for the shown folder's numbers level by level, so going into a
 * folder and back up needs no new walk. File-system folders only.
 */

const SIDES = ['left', 'right'] as const

/** Whether a panel can show disk usage: a folder on disk (not inside a zip, not another provider). */
export function usageAllowed(this: Store, side: Side): boolean {
  const p = this.state[side]
  return p.provider === 'FileSystem' && !p.archive
}

/** Ctrl+Shift+F2 (`usageView`): the usage view, or back to the list. */
export function toggleUsage(this: Store, side: Side = this.state.active): void {
  this.setView(this.state[side].view === 'usage' ? 'normal' : 'usage', side)
}

/** The panel entered the usage view: walk its folder. */
export function enterUsage(this: Store, side: Side): void {
  void this.startUsage(side)
}

/** The panel left the usage view: the walk stops and its tree is dropped. */
export function leaveUsage(this: Store, side: Side): void {
  const u = this.state[side].usage
  if (u?.walk != null) void window.pc.request('usage', { action: 'close', walk: u.walk }).catch(() => {})
  this.usagePending[side] = 'none'
  this.usageToken[side]++
  this.setPanel(side, { usage: null })
}

/** Starts a walk at the panel's folder (closing the panel's previous one). */
export async function startUsage(this: Store, side: Side): Promise<void> {
  const p = this.state[side]
  if (p.usage?.walk != null) void window.pc.request('usage', { action: 'close', walk: p.usage.walk }).catch(() => {})
  const root = p.path
  const token = ++this.usageToken[side]
  this.setPanel(side, { usage: newUsage(root) })
  try {
    const r = await window.pc.request('usage', { action: 'start', path: root })
    if (token !== this.usageToken[side] || this.state[side].view !== 'usage') {
      void window.pc.request('usage', { action: 'close', walk: r.walk }).catch(() => {})
      return
    }
    const cur = this.state[side].usage
    this.setPanel(side, { usage: cur ? { ...cur, walk: r.walk } : null })
    await this.usageLevel(side, true)
  } catch (e) {
    if (token !== this.usageToken[side]) return
    this.flash(`Disk usage: ${(e as Error).message}`)
  }
}

/** Asks for the shown folder's numbers (with files: its files read again) and re-sorts the panel. */
export async function usageLevel(this: Store, side: Side, files: boolean): Promise<void> {
  const u = this.state[side].usage
  if (!u || u.walk === null) return
  if (this.usageBusy[side]) {
    // One more after this one; files read again if any of the skipped requests wanted them.
    if (files || this.usagePending[side] === 'none') this.usagePending[side] = files ? 'files' : 'level'
    return
  }
  this.usageBusy[side] = true
  try {
    const path = this.state[side].path
    const r = await window.pc.request('usage', { action: 'level', walk: u.walk, path, files })
    const cur = this.state[side]
    if (!cur.usage || cur.usage.walk !== u.walk || cur.path !== path) return
    if (!r.inside) {
      // Above the walked folder (or another drive): a new walk there.
      void this.startUsage(side)
      return
    }
    this.applyUsage(side, { ...cur.usage, ev: r.ev ?? cur.usage.ev, level: levelView({ ...r, path, inside: true }, cur.usage.level) })
  } catch (e) {
    // The walk is gone (another session became active, or the bridge restarted): walk again.
    if (/unknown walk/i.test((e as Error).message)) void this.startUsage(side)
  } finally {
    this.usageBusy[side] = false
    const next = this.usagePending[side]
    this.usagePending[side] = 'none'
    if (next !== 'none') void this.usageLevel(side, next === 'files')
  }
}

/** Sets the usage state and re-sorts the entries, keeping the cursor on its item. */
export function applyUsage(this: Store, side: Side, usage: UsageState): void {
  const p = this.state[side]
  const at = p.entries[p.cursor]?.n
  this.setPanel(side, { usage })
  const entries = this.arrange(p.raw, p.sort, p.parent, p.filter, side)
  let cursor = at ? entries.findIndex((e) => e.n === at) : 0
  if (cursor < 0) cursor = Math.min(p.cursor, entries.length - 1)
  this.setPanel(side, { entries, cursor: Math.max(0, cursor) })
}

/** A `usage` event: progress of a panel's walk; the shown folder's numbers are asked for again. */
export function onUsage(this: Store, e: UsageEvent): void {
  for (const side of SIDES) {
    const u = this.state[side].usage
    if (u?.walk !== e.walk) continue
    this.setPanel(side, { usage: { ...u, ev: e } })
    void this.usageLevel(side, !e.running)
  }
}

/**
 * After the panel listed a folder in the usage view: outside the walked tree a new walk starts; inside, subfolders
 * gone from the listing leave the tree and new ones are walked, then the level is asked for with its files.
 */
export async function usageListed(this: Store, side: Side): Promise<void> {
  const p = this.state[side]
  if (p.view !== 'usage') return
  if (!this.usageAllowed(side)) {
    this.flash('Disk usage works on file-system folders only')
    this.leaveUsage(side)
    this.setPanel(side, { view: 'normal' })
    return
  }
  const u = p.usage
  if (!u || !insideRoot(u.root, p.path)) return this.startUsage(side)
  if (u.walk === null) return
  const names = p.raw.filter((e) => e.d && e !== UP).map((e) => e.n)
  try {
    await window.pc.request('usage', { action: 'sync', walk: u.walk, path: p.path, names })
  } catch {
    /* an unknown walk: the level below starts a new one */
  }
  await this.usageLevel(side, true)
}

/** Ctrl+R in the usage view: the shown folder is walked again (its root: the whole walk). */
export async function usageRefresh(this: Store, side: Side): Promise<void> {
  const p = this.state[side]
  const u = p.usage
  if (!u || u.walk === null) return this.reload(side)
  await this.reload(side)
  if (!u.ev?.done) return
  try {
    const r = await window.pc.request('usage', { action: 'refresh', walk: u.walk, path: p.path })
    const cur = this.state[side].usage
    if (cur && r.walk !== cur.walk) this.applyUsage(side, { ...cur, walk: r.walk, ev: null, level: null })
    void this.usageLevel(side, true)
  } catch (e) {
    this.flash(`Disk usage: ${(e as Error).message}`)
  }
}

/** Esc while counting: the walk stops; true when there was one to stop. */
export function stopUsage(this: Store, side: Side = this.state.active): boolean {
  const u = this.state[side].usage
  if (!u || u.walk === null || !u.ev || u.ev.done || u.ev.stopped) return false
  void window.pc.request('usage', { action: 'stop', walk: u.walk }).catch(() => {})
  return true
}

/** A click on a usage column header: name or size, the same column again reverses it. */
export function usageSortBy(this: Store, key: SortKey, side: Side = this.state.active): void {
  const u = this.state[side].usage
  if (!u) return
  this.applyUsage(side, { ...u, sort: nextUsageSort(u.sort, key) })
}
