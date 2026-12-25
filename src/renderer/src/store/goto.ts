// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { splitPath } from '../lib/entries'
import * as cursorModel from '../lib/cursor'
import type { CursorMove } from '../lib/cursor'
import { fullPath, isWithin, startPlace } from '../lib/goto'
import * as ps from '../lib/ps'
import type { GoToState } from './types'
import type { Store } from './index'

/**
 * Go to file (Ctrl+G, docs/architecture/go-to-file.md): the popup's state and actions. The index is in a helper
 * process of the app (src-tauri/src/search), started by the first query; nothing else starts one.
 */

/** Results asked for: more than anyone scrolls through, few enough to draw at once. */
const LIMIT = 100
/** While the index is built or renewed, the same search is repeated this often. */
const AGAIN_MS = 250

/** Opens the popup on the active panel's folder, or closes it. */
export async function goToFile(this: Store): Promise<void> {
  if (this.state.goto) return this.closeGoto()
  const p = this.panel()
  if (p.provider === 'Archive') return this.flash('Go to file does not search archives; Alt+F7 does')
  if (p.provider !== 'FileSystem' || p.pcDrive || p.content || !p.path) return this.flash('Go to file searches folders on disk')
  this.gotoToken++
  const token = this.gotoToken
  // At once, so what is typed next goes into the popup.
  this.set({ goto: { place: null, ask: false, text: '', items: [], total: 0, files: 0, busy: true, started: false, cursor: 0, error: null } })
  let start: ReturnType<typeof startPlace>
  try {
    const found = await window.pc.searchPlace(p.path)
    if (token !== this.gotoToken || !this.state.goto) return
    start = startPlace(found, this.gotoAgreed)
  } catch (e) {
    if (token !== this.gotoToken || !this.state.goto) return
    this.closeGoto()
    return this.flash((e as Error).message)
  }
  this.setGoto(start)
  if (!start.ask) void this.gotoSearch()
}

export function closeGoto(this: Store): void {
  if (!this.state.goto) return
  this.gotoToken++
  if (this.gotoTimer) clearTimeout(this.gotoTimer)
  this.gotoTimer = null
  this.set({ goto: null })
}

export function setGoto(this: Store, patch: Partial<GoToState>): void {
  if (this.state.goto) this.set({ goto: { ...this.state.goto, ...patch } })
}

/** Enter on the question: this folder may be indexed, until the app closes. */
export function gotoAgree(this: Store): void {
  const g = this.state.goto
  if (!g?.place || !g.ask) return
  this.gotoAgreed.push(g.place.root)
  this.setGoto({ ask: false })
  void this.gotoSearch()
}

export function gotoType(this: Store, text: string): void {
  this.setGoto({ text, cursor: 0 })
  void this.gotoSearch()
}

/** Ctrl+R: reads the folder again. */
export function gotoRescan(this: Store): void {
  this.gotoStale = true
  void this.gotoSearch()
}

/**
 * Searches for the present text. One search is on its way at a time; what is typed meanwhile is searched for when it
 * is back, so a slow answer never queues up others. Repeats itself while the index is being built.
 */
export async function gotoSearch(this: Store): Promise<void> {
  const g = this.state.goto
  if (!g?.place || g.ask) return
  if (this.gotoTimer) clearTimeout(this.gotoTimer)
  this.gotoTimer = null
  if (this.gotoRunning) {
    this.gotoAgain = true
    return
  }
  this.gotoRunning = true
  this.gotoAgain = false
  const token = this.gotoToken
  const { root } = g.place
  const { text } = g
  const rescan = this.gotoStale
  this.gotoStale = false
  let patch: Partial<GoToState>
  try {
    this.gotoRoot = root
    const r = await window.pc.searchQuery(root, text, LIMIT, rescan)
    patch = { items: r.items, total: r.total, files: r.files, busy: r.busy, started: true, error: null }
  } catch (e) {
    this.gotoRoot = ''
    patch = { items: [], total: 0, busy: false, started: true, error: (e as Error).message }
  }
  this.gotoRunning = false
  const now = this.state.goto
  // Closed, or opened again, meanwhile: a new popup's search waited for this one.
  if (!now || token !== this.gotoToken) {
    if (now) void this.gotoSearch()
    return
  }
  // The same search again keeps the cursor on its file; a new text starts at the best match.
  if (now.text === text) {
    const at = now.items[now.cursor]?.p
    const moved = now.cursor > 0 ? (patch.items ?? []).findIndex((i) => i.p === at) : 0
    patch.cursor = Math.max(0, moved)
  }
  this.setGoto(patch)
  if (this.gotoAgain || now.text !== text) return void this.gotoSearch()
  if (patch.busy) this.gotoTimer = setTimeout(() => void this.gotoSearch(), AGAIN_MS)
}

export function gotoMove(this: Store, move: CursorMove): void {
  const g = this.state.goto
  if (g) this.gotoCursor(cursorModel.moveTarget(move, g.cursor, g.items.length, this.listPage))
}

export function gotoCursor(this: Store, index: number): void {
  const g = this.state.goto
  if (g) this.setGoto({ cursor: cursorModel.clampCursor(index, g.items.length) })
}

/** The file at the cursor. */
export function gotoTarget(this: Store): { path: string; size: number } | null {
  const g = this.state.goto
  const item = g?.items[g.cursor]
  return g?.place && item ? { path: fullPath(g.place.root, item), size: item.s } : null
}

/** What the popup does with the file at the cursor. */
export function gotoAction(this: Store, action: 'open' | 'view' | 'viewWindow' | 'edit' | 'commandLine' | 'list'): void {
  const g = this.state.goto
  const t = this.gotoTarget()
  if (!g?.place || !t) return
  const { root } = g.place
  switch (action) {
    case 'open': {
      const [dir, leaf] = splitPath(t.path)
      this.closeGoto()
      this.setFocus('panel')
      void this.load(this.state.active, dir, { focusName: leaf })
      return
    }
    // The popup stays open under the viewer: Esc there comes back to the results.
    case 'view':
      return this.viewPath(t.path, 'FileSystem', t.size)
    case 'viewWindow':
      return this.viewPath(t.path, 'FileSystem', t.size, undefined, true)
    case 'edit': {
      const c = this.state.config
      this.closeGoto()
      void this.run(ps.editCmd(c.editor, t.path), { terminal: c.editorInTerminal })
      return
    }
    case 'commandLine':
      this.closeGoto()
      return this.putOnCommandLine(ps.cmdLineToken(t.path))
    case 'list': {
      const items = g.items.map((i) => ({ n: splitPath(i.p)[1], d: false, s: i.s, m: i.m * 1000, a: '', p: fullPath(root, i) }))
      this.closeGoto()
      this.set({
        list: { title: `Go to file: ${g.text.trim() || root}`, provider: 'FileSystem', items, format: null, cursor: g.cursor, selected: new Set(), actions: new Map() },
      })
      this.scheduleSelection()
    }
  }
}

/**
 * Runs `then` once no index keeps `paths` from being renamed, moved or deleted: Windows refuses that for a watched
 * folder and those above it. At once when the index has nothing to do with them.
 */
export function releaseIndex(this: Store, paths: readonly string[], then: () => void): void {
  if (!this.gotoRoot || !paths.some((p) => isWithin(this.gotoRoot, p))) return then()
  this.gotoRoot = ''
  // Failing to close it is no reason not to try the command, which then says what is wrong.
  window.pc.searchRelease([...paths]).then(then, then)
}
