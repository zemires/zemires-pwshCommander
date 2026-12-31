// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { splitPath } from '../lib/entries'
import * as cursorModel from '../lib/cursor'
import type { CursorMove } from '../lib/cursor'
import { fullPath, isWithin, parseAsked, startPlace, TEXT_MIN } from '../lib/goto'
import * as ps from '../lib/ps'
import type { GoToState } from './types'
import type { Store } from './index'

/**
 * Go to file (Ctrl+G, docs/architecture/go-to-file.md): the popup's state and actions. The index is in a helper
 * process of the app (src-tauri/src/search), started by the first query; nothing else starts one.
 */

/** Results asked for: more than anyone scrolls through, few enough to draw at once. */
const LIMIT = 100
/** What a text search may take while typing, and once more when that was not enough for all files (ms). */
const BUDGET = { typing: 100, thorough: 1500 }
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
  this.set({ goto: { place: null, ask: false, text: '', items: [], total: 0, files: 0, more: false, busy: true, started: false, cursor: 0, error: null } })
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

/** Ctrl+R: reads the folder again, by the command that does it; at once when the terminal is busy or no index is open. */
export function gotoRescan(this: Store): void {
  if (this.gotoRoot && this.state.ready && !this.state.busy) {
    this.setGoto({ busy: true })
    void this.echoIndex(ps.UPDATE_INDEX).then(() => this.gotoSearch())
    return
  }
  this.gotoStale = true
  if (this.gotoRoot) void this.echoIndex(ps.UPDATE_INDEX)
  void this.gotoSearch()
}

/**
 * Runs an index command in the terminal, for everyone to see and repeat. While another command runs it is held until
 * the prompt (flushIndexEcho): queued in the bridge, a folder left long ago would be opened again.
 */
export function echoIndex(this: Store, script: string): Promise<boolean> {
  if (!this.state.ready || this.state.busy) {
    // Opening a folder makes what was held for the one before pointless.
    if (script !== ps.UPDATE_INDEX) this.gotoHeld = [script]
    else if (!this.gotoHeld.includes(script)) this.gotoHeld.push(script)
    return Promise.resolve(false)
  }
  this.gotoEchoes++
  return this.run(script, { queue: true })
}

/** The prompt of the active session is back. */
export function flushIndexEcho(this: Store): void {
  const held = this.gotoHeld
  this.gotoHeld = []
  // Closed meanwhile: showing the command now would open it again.
  if (this.gotoRoot) for (const script of held) void this.echoIndex(script)
}

/** A cmdlet opened the index for `root`, or closed it. Naming a folder there is agreeing to index it. */
export function onIndex(this: Store, root: string | null): void {
  this.gotoRoot = root ?? ''
  if (root && !this.gotoAgreed.includes(root)) this.gotoAgreed.push(root)
}

/**
 * Searches for the present text. One search is on its way at a time; what is typed meanwhile is searched for when it
 * is back, so a slow answer never queues up others. Repeats itself while the index is being built.
 */
export async function gotoSearch(this: Store, thorough = false): Promise<void> {
  const g = this.state.goto
  if (!g?.place || g.ask) return
  if (this.gotoTimer) clearTimeout(this.gotoTimer)
  this.gotoTimer = null
  if (this.gotoRunning) {
    this.gotoAgain = true
    return
  }
  const asked = parseAsked(g.text)
  // Not in a cloud folder: reading its files would download them. The popup says so.
  if (asked.kind !== 'files' && (g.place.kind === 'cloud' || asked.text.trim().length < TEXT_MIN)) {
    return this.setGoto({ items: [], total: 0, more: false, busy: false, error: null, cursor: 0 })
  }
  this.gotoRunning = true
  this.gotoAgain = false
  const token = this.gotoToken
  const { root } = g.place
  const { text } = g
  const rescan = this.gotoStale
  this.gotoStale = false
  let patch: Partial<GoToState>
  let cut = false
  try {
    this.gotoRoot = root
    const budget = asked.kind === 'files' ? null : thorough ? BUDGET.thorough : BUDGET.typing
    const r = await window.pc.searchQuery(root, asked.text, LIMIT, rescan, budget, asked.kind === 'definitions')
    cut = r.cut === true
    // It searches already: the command only shows what happened, and finds the index open.
    if (r.started) void this.echoIndex(ps.startIndexCmd(root))
    patch = { items: r.items, total: r.total, files: r.files, more: r.more === true, busy: r.busy, started: true, error: null }
  } catch (e) {
    this.gotoRoot = ''
    patch = { items: [], total: 0, more: false, busy: false, started: true, error: (e as Error).message }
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
    const at = now.items[now.cursor]
    const moved = now.cursor > 0 ? (patch.items ?? []).findIndex((i) => i.p === at?.p && i.l === at.l) : 0
    patch.cursor = Math.max(0, moved)
  }
  this.setGoto(patch)
  if (this.gotoAgain || now.text !== text) return void this.gotoSearch()
  if (cut && !patch.busy && !thorough) return void this.gotoSearch(true)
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

/** The file at the cursor, and where to open it: the match's line with its text, or the line typed after the name. */
export function gotoTarget(this: Store): { path: string; size: number; line?: number; find?: string } | null {
  const g = this.state.goto
  const item = g?.items[g.cursor]
  if (!g?.place || !item) return null
  const asked = parseAsked(g.text)
  const line = item.l ?? asked.line ?? undefined
  return { path: fullPath(g.place.root, item), size: item.s, line, find: item.l === undefined ? undefined : asked.text }
}

/** A file on disk is being opened (shown, edited, started): Go to file remembers it. Never in the way of opening it. */
export function noteOpened(this: Store, path: string): void {
  window.pc.searchOpened(path).catch(() => undefined)
}

/** What the popup does with the file at the cursor. */
export function gotoAction(this: Store, action: 'open' | 'view' | 'viewWindow' | 'edit' | 'commandLine' | 'list'): void {
  const g = this.state.goto
  const t = this.gotoTarget()
  if (!g?.place || !t) return
  const { root } = g.place
  if (action !== 'commandLine' && action !== 'list') this.noteOpened(t.path)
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
      return this.viewPath(t.path, 'FileSystem', t.size, t.find, false, false, t.line)
    case 'viewWindow':
      return this.viewPath(t.path, 'FileSystem', t.size, t.find, true, false, t.line)
    case 'edit': {
      const c = this.state.config
      this.closeGoto()
      void this.run(ps.editCmd(c.editor, t.path, t.line), { terminal: c.editorInTerminal })
      return
    }
    case 'commandLine':
      this.closeGoto()
      return this.putOnCommandLine(ps.cmdLineToken(t.path))
    case 'list': {
      // A file once, however many of its lines match.
      const files = [...new Map(g.items.map((i) => [i.p, i])).values()]
      const cursor = Math.max(0, files.findIndex((i) => i.p === g.items[g.cursor].p))
      const items = files.map((i) => ({ n: splitPath(i.p)[1], d: false, s: i.s, m: i.m * 1000, a: '', p: fullPath(root, i) }))
      this.closeGoto()
      this.set({
        list: { title: `Go to file: ${g.text.trim() || root}`, provider: 'FileSystem', items, format: null, cursor, selected: new Set(), actions: new Map() },
      })
      this.scheduleSelection()
    }
  }
}

/**
 * Runs `then` once no index keeps `paths` from being renamed, moved or deleted: Windows refuses that for a watched
 * folder and those above it. At once when the index has nothing to do with them. `then` starts the command right away
 * (not after an await): while the terminal is busy, the index closes in the same line, so the user is asked once, and
 * it stays open when they cancel.
 */
export function releaseIndex(this: Store, paths: readonly string[], then: () => void): void {
  if (!this.gotoRoot || !paths.some((p) => isWithin(this.gotoRoot, p))) return then()
  if (this.state.busy) {
    this.runFirst = ps.STOP_INDEX
    try {
      return then()
    } finally {
      this.runFirst = ''
    }
  }
  this.gotoRoot = ''
  // Failing to close it is no reason not to try the command, which then says what is wrong.
  void this.run(ps.STOP_INDEX).then(then)
}
