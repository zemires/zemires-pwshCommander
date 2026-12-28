// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { ColumnLayout } from '@shared/columns'
import { layoutKey } from '../lib/columns'
import { formatModel, listViewModel, type ColumnModel, type ColumnTarget } from '../lib/columnModel'
import { formatKey, formatTitle } from '../lib/formatLayout'
import type { DecorateEvent, Entry, Listing, PcMenuItem } from '@shared/protocol'
import type { Config } from '@shared/config'
import { applyDecorate, carryOver, remapEntries, unionTags } from '../lib/decorations'
import { emptyColumns, findMatch, formatNameColumn, joinPath, nextSort, type QuickMode, quickPattern, samePath, sortEntries, type SortKey, type SortSpec, UP } from '../lib/entries'
import { transferable } from '../lib/transfer'
import { driveKey } from '../lib/drives'
import { folderGone } from '../lib/scriptDrive'
import { focusAfter, historyEntries, moveTo, stepIndex, visit, without } from '../lib/history'
import { folderItem, folderMenuDefs, FROM_PARENT } from '../lib/folderItem'
import { keyHints } from '../lib/keys'
import { menuFor, missingTags } from '../lib/menu'
import { type ShortcutStep, shortcutStep } from '../lib/shortcut'
import type { CursorModel, CursorMove } from '../lib/cursor'
import * as cursorModel from '../lib/cursor'
import * as ps from '../lib/ps'
import { clampThumb, stepThumb } from '../lib/thumbs'
import { sortUsage } from '../lib/usage'
import { commandFor, type KeyContext } from '../lib/scope'
import type { ColumnPlace, ContextMenuItem, MenuItem, Panel, PanelView, Side } from './types'
import type { Store } from './index'

/** The panels: listing, cursor and selection, quick filter and search, sorting, renaming, item menus. */

/**
 * A listing's entries and folder decorations (API 1.7). A listing of the folder the panel shows keeps the last
 * decorate event's cells, styles, tags and status until its own event comes; another folder starts bare.
 */
export function decorFields(
  this: Store,
  p: Panel,
  l: Listing,
): Pick<Panel, 'raw' | 'tags' | 'listTags' | 'decorate' | 'status' | 'statusTitle'> {
  const listTags = unionTags(l.tags, [])
  if (l.decorErrors) for (const [name, message] of Object.entries(l.decorErrors)) this.decorError(name, message)
  const same = samePath(p.path, l.path) && !!l.decorate
  if (!same) return { raw: l.items, tags: listTags, listTags, decorate: l.decorate ?? null, status: '', statusTitle: '' }
  const carried = p.tags.filter((t) => !p.listTags.includes(t))
  return {
    raw: carryOver(p.raw, p.columns, l.items, l.columns ?? []),
    tags: unionTags(listTags, carried),
    listTags,
    decorate: l.decorate ?? null,
    status: p.status,
    statusTitle: p.statusTitle,
  }
}

/** A decorate event: applied to the panels whose listing it answers (by id), in place, cursor and selection kept. */
export function onDecorate(this: Store, e: DecorateEvent): void {
  for (const [name, message] of Object.entries(e.errors)) this.decorError(name, message)
  for (const side of ['left', 'right'] as const) {
    const p = this.state[side]
    if (!p.decorate || !e.ids.includes(p.decorate)) continue
    const raw = applyDecorate(p.raw, p.columns, e)
    this.setPanel(side, {
      raw,
      entries: remapEntries(p.entries, p.raw, raw),
      tags: unionTags(p.listTags, e.tags),
      status: e.status,
      statusTitle: e.title,
    })
  }
}

/** A failing decoration (a -Test, -Folder or colour rule) says so once per message, not at every listing. */
export function decorError(this: Store, name: string, message: string): void {
  const key = `${name}\u0000${message}`
  if (this.decorErrorsSeen.has(key)) return
  this.decorErrorsSeen.add(key)
  this.flash(`${name}: ${message}`)
}

/** Keep calculated folder sizes for folders that still exist after a re-list. */
export function keepExisting(sizes: ReadonlyMap<string, number | null>, items: Entry[]): ReadonlyMap<string, number | null> {
  if (sizes.size === 0) return sizes
  const dirs = new Set(items.filter((i) => i.d).map((i) => i.n))
  return new Map([...sizes].filter(([n]) => dirs.has(n)))
}

/** Opens the first folder that lists: the last run's, the configured start folder, then home. */
export async function openStart(this: Store, side: Side, candidates: string[], opts: { cd?: boolean } = {}): Promise<void> {
  const seen = new Set<string>()
  for (const path of candidates) {
    if (!path || seen.has(path.toLowerCase())) continue
    seen.add(path.toLowerCase())
    if (await this.load(side, path, { ...opts, quiet: true })) return
  }
}

/**
 * Select-PcItem: selects the names in a panel, after going to their folder when dir is given. With cursor
 * (-Cursor) the cursor goes to the first name instead; a name not listed yet (a file a command is writing) gets it
 * from the next listing, the prompt's reload.
 */
export function onSelect(this: Store, side: Side, names: string[], dir: string | null, add: boolean, cursor = false): void {
  if (cursor) {
    const name = names[0]
    if (!name) return
    const p = this.state[side]
    const i = p.loading ? -1 : p.entries.findIndex((e) => e !== UP && e.n.toLowerCase() === name.toLowerCase())
    if (i >= 0) this.setPanel(side, { cursor: i })
    else this.pendingFocus[side] = name
    return
  }
  if (dir && !samePath(this.state[side].path, dir)) {
    this.pendingSelect[side] = names
    void this.load(side, dir, { cd: side === this.state.active, focusName: names[0] }).then((ok) => {
      if (!ok) this.pendingSelect[side] = null
    })
    return
  }
  this.selectNames(side, names, add)
}

/** Selects the panel's entries with these names (case-insensitive); flashes how many it did not find. */
export function selectNames(this: Store, side: Side, names: string[], add: boolean): void {
  const p = this.state[side]
  const byName = new Map(p.entries.filter((e) => e !== UP).map((e) => [e.n.toLowerCase(), e.n]))
  const selected = new Set(add ? p.selected : [])
  let missing = 0
  for (const n of names) {
    const real = byName.get(n.toLowerCase())
    if (real) selected.add(real)
    else missing++
  }
  this.setPanel(side, { selected })
  if (missing > 0) this.flash(`Select-PcItem: ${missing} of ${names.length} items not found in the panel`)
}

/** Lists a folder into a panel. Resolves false when it could not be listed (quiet: without a message). */
export async function load(
  this: Store,
  side: Side,
  path: string,
  /** historyIndex: opened from the folder history (back/forward/menu), so it moves there instead of adding. */
  opts: { focusName?: string; cd?: boolean; quiet?: boolean; historyIndex?: number } = {},
): Promise<boolean> {
  const token = ++this.loadToken[side]
  this.listedAt[side] = Date.now()
  this.setPanel(side, { loading: true })
  try {
    const l = await window.pc.request('list', { path, format: this.state[side].view === 'format' })
    if (token !== this.loadToken[side]) return false
    const p = this.state[side]
    // The quick filter belongs to the folder it was typed in.
    const filter = samePath(p.path, l.path) ? p.filter : ''
    const decor = this.decorFields(p, l)
    const entries = this.arrange(decor.raw, p.sort, l.parent, filter, side)
    const focus = opts.focusName ?? this.pendingFocus[side]
    this.pendingFocus[side] = null
    let cursor = 0
    if (focus) cursor = Math.max(0, entries.findIndex((x) => x.n.toLowerCase() === focus.toLowerCase()))
    this.setPanel(side, {
      path: l.path,
      provider: l.provider,
      parent: l.parent,
      archive: l.archive ?? '',
      archiveWrite: l.archiveOps?.write ?? true,
      pcDrive: l.pcDrive ?? null,
      content: l.content ?? false,
      columns: l.columns ?? [],
      columnsCut: l.columnsCut ?? false,
      space: l.space ?? null,
      ...decor,
      entries,
      cursor,
      selected: new Set(),
      loading: false,
      error: null,
      renaming: false,
      dirSizes: samePath(p.path, l.path) ? keepExisting(p.dirSizes, l.items) : new Map(),
      filter,
      quick: samePath(p.path, l.path) ? p.quick : null,
      format: l.format ?? null,
      history: opts.historyIndex === undefined ? visit(p.history, l.path) : moveTo(p.history, opts.historyIndex, l.path),
    })
    this.scheduleDriveRefresh(side)
    const drive = driveKey(l.path)
    if (drive) this.lastDirs.set(drive, l.path)
    if (side === this.state.active && opts.cd !== false) this.syncShell()
    const names = this.pendingSelect[side]
    this.pendingSelect[side] = null
    if (names) this.selectNames(side, names, false)
    if (this.state[side].view === 'usage') void this.usageListed(side)
    return true
  } catch (err) {
    if (token !== this.loadToken[side]) return false
    this.setPanel(side, { loading: false })
    if (!opts.quiet) this.flash((err as Error).message)
    return false
  }
}

/** Opens entry index of the panel's folder history; an entry that no longer lists is dropped. */
export async function goHistory(this: Store, side: Side, index: number): Promise<void> {
  const p = this.state[side]
  const path = p.history.paths[index]
  if (path === undefined || index === p.history.index) return
  const ok = await this.load(side, path, { historyIndex: index, quiet: true, focusName: focusAfter(p.path, path) })
  if (ok) return
  const h = this.state[side].history
  if (h.paths[index] !== path) return // the history changed meanwhile
  this.setPanel(side, { history: without(h, index) })
  this.flash(`${path} cannot be opened: removed from the history`)
}

/** Alt+Left (delta -1) / Alt+Right (+1): the previous / next folder of the panel's history. */
export function historyStep(this: Store, delta: number, side: Side = this.state.active): void {
  const i = stepIndex(this.state[side].history, delta)
  if (i !== null) void this.goHistory(side, i)
}

/** The panel's folder history as a menu, newest first (header button, Alt+Down). */
export function historyMenu(this: Store, side: Side = this.state.active): void {
  const entries = historyEntries(this.state[side].history)
  if (entries.length === 0) return this.flash('No folder history yet')
  const items: MenuItem[] = entries.map((e) => ({
    label: e.path,
    hint: e.current ? 'current' : undefined,
    run: () => {
      this.activate(side)
      void this.goHistory(side, e.index)
    },
  }))
  this.openDialog({ kind: 'menu', title: `Folder history: ${side} panel`, items, filter: items.length > 8 })
}

/**
 * Switches a panel between the normal columns and the PowerShell format view (the items' table view from
 * their format data). The panel re-lists, keeping cursor and selection.
 */
export function toggleView(this: Store, side: Side = this.state.active): void {
  this.setView(this.state[side].view === 'format' ? 'normal' : 'format', side)
}

/**
 * A panel's view: the normal columns, the PowerShell format view or the gallery (#163, thumbnails). Only the format
 * view lists differently, so only going to or from it re-lists (keeping cursor and selection).
 */
export function setView(this: Store, view: PanelView, side: Side = this.state.active): void {
  const p = this.state[side]
  if (p.view === view) return
  if (view === 'usage' && !this.usageAllowed(side)) return this.flash('Disk usage works on file-system folders only')
  const relist = p.view === 'format' || view === 'format'
  if (view !== 'gallery') this.gridCols[side] = 1
  if (p.view === 'usage') this.leaveUsage(side)
  this.setPanel(side, { view, format: view === 'format' ? p.format : null })
  if (view === 'usage') this.enterUsage(side)
  // The usage view sorts by size, the others by the panel's sort: re-arrange on the way in and out.
  if (!relist && (view === 'usage' || p.view === 'usage')) {
    const cur = this.state[side]
    const name = cur.entries[cur.cursor]?.n
    const entries = this.arrange(cur.raw, cur.sort, cur.parent, cur.filter, side)
    this.setPanel(side, { entries, cursor: Math.max(0, entries.findIndex((x) => x.n === name)) })
  }
  if (relist) void this.reload(side)
}

/** Ctrl+Shift+F1: the gallery, or back to the normal view. */
export function toggleGallery(this: Store, side: Side = this.state.active): void {
  this.setView(this.state[side].view === 'gallery' ? 'normal' : 'gallery', side)
}

/** A panel's gallery thumbnail size (clamped; saved in session.json). */
export function setThumbSize(this: Store, size: number, side: Side = this.state.active): void {
  const thumbSize = clampThumb(size)
  if (thumbSize !== this.state[side].thumbSize) this.setPanel(side, { thumbSize })
}

/** thumbBigger / thumbSmaller, Ctrl+wheel: the next size step; outside the gallery it says where it applies. */
export function stepThumbSize(this: Store, dir: 1 | -1, side: Side = this.state.active): void {
  const p = this.state[side]
  if (p.view !== 'gallery') return this.flash('Thumbnail size: switch the panel to the gallery view first (Ctrl+Shift+F1)')
  this.setThumbSize(stepThumb(p.thumbSize, dir), side)
}

/**
 * A panel on a plugin drive with -Refresh re-lists itself at that interval, keeping cursor and selection.
 * The timer restarts after every listing, so a slow -List never stacks reloads; while the panel renames in
 * place, the reload waits for the next tick.
 */
export function scheduleDriveRefresh(this: Store, side: Side): void {
  const t = this.driveTimers[side]
  if (t) clearTimeout(t)
  this.driveTimers[side] = null
  const ms = this.state[side].pcDrive?.refresh ?? 0
  if (ms <= 0) return
  this.driveTimers[side] = setTimeout(() => {
    this.driveTimers[side] = null
    if (this.state[side].renaming) return this.scheduleDriveRefresh(side)
    void this.reload(side, { keepOnError: true })
  }, ms)
}
/** How long after a panel's last listing a focus reload skips it (a prompt's reload, a navigation). */
export const FOCUS_RELOAD_GAP = 1000

/**
 * The window got the focus back (from another app, or restored from the taskbar): both panels re-list, so
 * changes made outside the app show without Ctrl+R. Debounced, since focus can flicker (a native dialog
 * closing); a panel that is loading, renaming in place, or listed less than FOCUS_RELOAD_GAP ago is skipped.
 */
export function reloadOnFocus(this: Store): void {
  if (this.focusTimer) clearTimeout(this.focusTimer)
  this.focusTimer = setTimeout(() => {
    this.focusTimer = null
    const now = Date.now()
    for (const side of ['left', 'right'] as const) {
      const p = this.state[side]
      if (p.loading || p.renaming || now - this.listedAt[side] < FOCUS_RELOAD_GAP) continue
      void this.reload(side)
    }
  }, 150)
}

/** Re-list keeping cursor and selection by name. Falls back to the nearest existing parent. */
export async function reload(this: Store, side: Side, opts: { keepOnError?: boolean } = {}): Promise<void> {
  const p = this.state[side]
  // A listing on its way is newer anyway; re-listing the old folder would cancel it (Select-PcItem's
  // go-to-folder races the prompt's reload).
  if (!p.path || p.loading) return
  const token = ++this.loadToken[side]
  this.listedAt[side] = Date.now()
  try {
    const l = await window.pc.request('list', { path: p.path, format: p.view === 'format' })
    if (token !== this.loadToken[side]) return
    const cur = this.state[side]
    const decor = this.decorFields(cur, l)
    const entries = this.arrange(decor.raw, cur.sort, l.parent, cur.filter, side)
    const want = this.pendingFocus[side] ?? cur.entries[cur.cursor]?.n
    this.pendingFocus[side] = null
    let cursor = want ? entries.findIndex((x) => x.n.toLowerCase() === want.toLowerCase()) : -1
    if (cursor < 0) cursor = Math.min(cur.cursor, entries.length - 1)
    const names = new Set(l.items.map((x) => x.n))
    const selected = new Set([...cur.selected].filter((n) => names.has(n)))
    this.setPanel(side, {
      ...decor,
      entries,
      cursor: Math.max(0, cursor),
      selected,
      parent: l.parent,
      provider: l.provider,
      archive: l.archive ?? '',
      archiveWrite: l.archiveOps?.write ?? true,
      pcDrive: l.pcDrive ?? null,
      content: l.content ?? false,
      columns: l.columns ?? [],
      columnsCut: l.columnsCut ?? false,
      space: l.space ?? null,
      dirSizes: keepExisting(cur.dirSizes, l.items),
      format: l.format ?? null,
    })
    this.scheduleDriveRefresh(side)
    if (this.state[side].view === 'usage') void this.usageListed(side)
  } catch (err) {
    if (token !== this.loadToken[side]) return
    // A plugin drive's refresh tick: a passing failure (a network blip) must not move the panel; a folder that is
    // gone (a process that exited, in Proc:) goes up like any reload.
    if (opts.keepOnError && !folderGone(err as Error)) {
      this.flash((err as Error).message)
      return this.scheduleDriveRefresh(side)
    }
    if (p.parent) void this.load(side, p.parent, { cd: side === this.state.active })
  }
}

export function arrange(this: Store, items: Entry[], sort: SortSpec, parent: string | null, filter: string, side?: Side): Entry[] {
  // The usage view (#33) has its own order: by size on disk, files and folders mixed.
  const usage = side && this.state[side].view === 'usage' ? this.state[side].usage : null
  let sorted = usage ? sortUsage(items, usage.level, usage.sort, this.state.showHidden) : sortEntries(items, sort, this.state.showHidden)
  const re = quickPattern(filter, 'filter')
  if (re) sorted = sorted.filter((e) => re.test(e.n))
  return parent ? [UP, ...sorted] : sorted
}

/** Apply settings for live preview without saving them. */
export function previewConfig(this: Store, patch: Partial<Config>): void {
  this.set({ config: { ...this.state.config, ...patch } })
  if (patch.showHidden !== undefined) this.applyHidden(patch.showHidden)
}

export async function saveConfig(this: Store, patch: Partial<Config>): Promise<void> {
  try {
    const config = await window.pc.saveConfig(patch)
    // The file holds the last dock; whether the pane is open now (agentDock 'hidden') stays as it is.
    this.set({ config: { ...config, agentDock: this.state.config.agentDock } })
    this.applyHidden(config.showHidden)
  } catch (e) {
    this.flash(`Could not save settings: ${(e as Error).message}`)
  }
}

/** The column layout a panel's view (or the list popup) follows, and its columns now (#198). */
export function columnTarget(this: Store, where: ColumnPlace): ColumnTarget {
  if (where === 'list') return this.listColumnTarget()
  const p = this.state[where]
  const key = layoutKey(p)
  if (p.view === 'format' && p.format && p.format.columns.length > 0) {
    const { type, columns } = p.format
    return { setting: 'formatColumns', key: formatKey(key, type), title: formatTitle(type), model: formatModel(columns, formatNameColumn(columns, p.entries), false) }
  }
  const title = `Columns: ${p.pcDrive ? `${p.pcDrive.name}:` : key}`
  return { setting: 'columns', key, title, model: listViewModel(p.columns, emptyColumns(p.raw, p.provider)) }
}

/** Changes and saves the column layout of a view; one that is back to the defaults goes. */
export function changeColumns(this: Store, where: ColumnPlace, change: (m: ColumnModel, layout: ColumnLayout | undefined) => ColumnLayout): void {
  const target = this.columnTarget(where)
  this.saveColumns(target, change(target.model, this.state.config[target.setting][target.key]))
}

/** Saves a layout where the target says. */
export function saveColumns(this: Store, { setting, key, model }: ColumnTarget, layout: ColumnLayout): void {
  const { config } = this.state
  const { [key]: _old, ...others } = config[setting]
  const patch = { [setting]: model.isDefault(layout) ? others : { ...config[setting], [key]: layout } }
  this.set({ config: { ...config, ...patch } })
  void window.pc.saveConfig(patch).catch(() => undefined)
}

/** Columns' widths, in characters. */
export function setColumnWidths(this: Store, where: ColumnPlace, widths: readonly (readonly [id: string, width: number])[]): void {
  this.changeColumns(where, (m, layout) => widths.reduce<ColumnLayout | undefined>((l, [id, w]) => m.width(l, id, w), layout) ?? [])
}

/** Moves a column right after another one (the front: ColumnModel.move). */
export function moveColumn(this: Store, where: ColumnPlace, id: string, after: string): void {
  this.changeColumns(where, (m, layout) => m.move(layout, id, after))
}

/** Fits all columns of a view. */
export function fitAllColumns(this: Store, where: ColumnPlace = this.state.active): void {
  const fit = this.columnFitter[where]
  if (fit) fit()
  else this.flash('This view has no columns to fit')
}

/** "Columns…": the columns of a view. */
export function openColumnsDialog(this: Store, where: ColumnPlace = this.state.active): void {
  const target = this.columnTarget(where)
  this.openDialog({ kind: 'columns', title: target.title, target, layout: this.state.config[target.setting][target.key] })
}

/** The menu of a view's column headers: which columns show, and their widths and order. */
export function openColumnMenu(this: Store, where: ColumnPlace, x: number, y: number): void {
  this.closeContextMenu()
  // An item menu still waiting for its folders' tags does not open over this one.
  this.menuToken++
  const { model, setting, key } = this.columnTarget(where)
  // The column with the names always shows: not in the menu.
  const choices = model.choices(this.state.config[setting][key]).filter((c) => !c.locked)
  const items: ContextMenuItem[] = choices.map((c) => ({
    label: c.label,
    hint: c.shown ? '✓' : undefined,
    run: () => this.changeColumns(where, (m, layout) => m.show(layout, c.id, !c.shown)),
  }))
  if (items.length > 0) items.push({ label: '', separator: true })
  items.push(
    { label: 'Fit all columns', run: () => this.fitAllColumns(where) },
    { label: 'Reset widths', run: () => this.changeColumns(where, (m, layout) => m.resetWidths(layout)) },
    { label: 'Reset order', run: () => this.changeColumns(where, (m, layout) => m.resetOrder(layout)) },
    { label: '', separator: true },
    { label: 'Columns…', hint: keyHints(this.keymap).get('columnsDialog'), run: () => this.openColumnsDialog(where) },
  )
  this.set({ contextMenu: { x, y, items } })
}

/** Shows or hides hidden items in both panels, keeping the cursor on its item. */
export function applyHidden(this: Store, show: boolean): void {
  if (show === this.state.showHidden) return
  this.set({ showHidden: show })
  for (const s of ['left', 'right'] as const) {
    const p = this.state[s]
    const name = p.entries[p.cursor]?.n
    const entries = this.arrange(p.raw, p.sort, p.parent, p.filter, s)
    this.setPanel(s, { entries, cursor: Math.max(0, entries.findIndex((x) => x.n === name)) })
  }
}

export function cursorEntry(this: Store, side: Side = this.state.active): Entry | undefined {
  const p = this.panel(side)
  return p.entries[p.cursor]
}

/** Selected names, or the cursor item (never ".."). */
export function targets(this: Store, side: Side = this.state.active): string[] {
  const p = this.panel(side)
  if (p.selected.size > 0) return p.entries.filter((e) => p.selected.has(e.n)).map((e) => e.n)
  const c = p.entries[p.cursor]
  return c && c !== UP ? [c.n] : []
}

export function pathsArg(this: Store, names: string[]): string {
  const p = this.panel()
  return ps.pathsArg(
    names,
    names.map((n) => joinPath(p.path, n)),
    samePath(p.path, this.shellLocation),
  )
}

/** A panel's cursor and selection for lib/cursor: selection by name, ".." not selectable. */
export function panelModel(this: Store, side: Side): CursorModel<string> {
  const p = this.state[side]
  return {
    count: p.entries.length,
    cursor: p.cursor,
    selected: p.selected,
    key: (i) => {
      const e = p.entries[i]
      return e && e !== UP ? e.n : undefined
    },
  }
}

export function moveCursor(this: Store, to: number, side: Side = this.state.active): void {
  const p = this.state[side]
  const cursor = cursorModel.clampCursor(to, p.entries.length)
  if (cursor !== p.cursor) this.setPanel(side, { cursor })
}

/** Where a cursor key takes the active panel's cursor (not clamped). */
export function moveTarget(this: Store, move: CursorMove): number {
  const p = this.panel()
  const side = this.state.active
  const cols = p.view === 'gallery' ? this.gridCols[side] : 1
  return cursorModel.moveTarget(move, p.cursor, p.entries.length, this.pageSize[side], cols)
}

/** cursorUp…end in the active panel. */
export function moveBy(this: Store, move: CursorMove): void {
  this.moveCursor(this.moveTarget(move))
}

/** Ctrl+click toggles the item; Shift+click selects from the cursor item to the clicked one. */
export function clickRow(this: Store, side: Side, index: number, toggle: boolean, range = false): void {
  if (side !== this.state.active) this.activate(side)
  if (range) this.selectRange(side, this.state[side].cursor, index)
  this.moveCursor(index, side)
  if (toggle && !range) this.toggle(side, index)
  this.setFocus('panel')
}

/**
 * A drag out of a panel (file system only): the selection when the dragged row is selected, else that row
 * alone (the selection stays). Main starts a Windows file drag.
 */
export function startDrag(this: Store, side: Side, index: number): void {
  const p = this.state[side]
  const e = p.entries[index]
  if (!e || e === UP || p.provider !== 'FileSystem') return
  const names = p.selected.has(e.n) ? p.entries.filter((x) => p.selected.has(x.n)).map((x) => x.n) : [e.n]
  const paths = names.map((n) => joinPath(p.path, n))
  this.dragSource = { side, paths }
  window.pc.startDrag(paths)
}

/** Shift+Home/End/PgUp/PgDn: selects from the cursor item to `index` and moves the cursor there. */
export function selectTo(this: Store, index: number): void {
  const side = this.state.active
  const r = cursorModel.selectTo(this.panelModel(side), index)
  if (!r) return
  this.setPanel(side, { selected: r.selected })
  this.moveCursor(r.cursor)
}

/** Adds the items from `from` to `to` (both included, ".." skipped) to the panel's selection. */
export function selectRange(this: Store, side: Side, from: number, to: number): void {
  this.setPanel(side, { selected: cursorModel.selectRange(this.panelModel(side), from, to) })
}

export function toggle(this: Store, side: Side, index: number): void {
  const selected = cursorModel.toggleAt(this.panelModel(side), index)
  if (selected) this.setPanel(side, { selected })
}

/**
 * Open the box under the active panel. The filter box starts with the current filter to edit it;
 * the search box starts with `text` (Alt+<character>) and jumps to its first match.
 */
export function openQuick(this: Store, mode: QuickMode, text = ''): void {
  const p = this.panel()
  this.setPanel(this.state.active, { quick: { mode, text: mode === 'filter' ? p.filter : text } })
  if (mode === 'search' && text) this.searchStep(0)
}

export function setQuickText(this: Store, text: string): void {
  const side = this.state.active
  const p = this.panel()
  if (!p.quick) return
  this.setPanel(side, { quick: { ...p.quick, text } })
  if (p.quick.mode === 'filter') this.applyFilter(side, text)
  else this.searchStep(0)
}

/** Quick search: jump to the next (1) or previous (-1) match; 0 = from the cursor itself, while typing. */
export function searchStep(this: Store, step: 0 | 1 | -1): void {
  const p = this.panel()
  const re = quickPattern(p.quick?.text ?? '', 'search')
  if (!re || p.entries.length === 0) return
  const i = findMatch(p.entries, re, p.cursor + step, step === -1 ? -1 : 1)
  if (i >= 0) this.moveCursor(i)
}

/** Close the box; the filter stays unless `clear`. */
export function closeQuick(this: Store, clear = false): void {
  const side = this.state.active
  if (clear && this.panel().quick?.mode === 'filter') this.applyFilter(side, '')
  if (this.panel().quick) this.setPanel(side, { quick: null })
}

/** Re-filter keeping the cursor on its item; selected items that get hidden are deselected. */
export function applyFilter(this: Store, side: Side, filter: string): void {
  const p = this.state[side]
  if (filter === p.filter) return
  const name = p.entries[p.cursor]?.n
  const entries = this.arrange(p.raw, p.sort, p.parent, filter, side)
  const visible = new Set(entries.map((x) => x.n))
  const selected = new Set([...p.selected].filter((n) => visible.has(n)))
  let cursor = entries.findIndex((x) => x.n === name)
  // Cursor item filtered out: go to the first match rather than "..".
  if (cursor < 0) cursor = entries[0] === UP && entries.length > 1 ? 1 : 0
  this.setPanel(side, { filter, entries, cursor, selected })
}

/** Space on a folder: calculate its total size in the background and show it in the Size column. */
export function calcDirSize(this: Store, side: Side, index: number): void {
  const p = this.state[side]
  const e = p.entries[index]
  if (!e || e === UP || !e.d || (!transferable(p) && p.provider !== 'Archive') || p.dirSizes.get(e.n) === null) return
  const dir = p.path
  const put = (size: number | null | undefined): void => {
    const cur = this.state[side]
    if (!samePath(cur.path, dir)) return // navigated away meanwhile
    const dirSizes = new Map(cur.dirSizes)
    if (size === undefined) dirSizes.delete(e.n)
    else dirSizes.set(e.n, size)
    this.setPanel(side, { dirSizes })
  }
  put(null)
  window.pc
    .request('dirSize', { path: joinPath(dir, e.n) })
    .then((r) => put(r.size))
    .catch((err: Error) => {
      put(undefined)
      this.flash(err.message)
    })
}

/**
 * Enter on a .lnk file (#134): a shortcut to a folder (or an archive) opens it in the active panel; a missing target
 * flashes; anything else, or a shortcut the bridge cannot read, runs open (the usual Invoke-Item).
 * navigate runs just before the panel goes there (the list popup closes).
 */
export async function openShortcut(this: Store, path: string, open: () => void, navigate?: () => void): Promise<void> {
  let step: ShortcutStep
  try {
    step = shortcutStep(await window.pc.request('shortcut', { path }))
  } catch {
    step = { kind: 'open' }
  }
  if (step.kind === 'open') return open()
  if (step.kind === 'flash') return this.flash(step.message)
  navigate?.()
  await this.load(this.state.active, step.path)
}

export function selectWhere(this: Store, pred: (e: Entry) => boolean, on: boolean): void {
  const p = this.panel()
  const selected = new Set(p.selected)
  for (const e of p.entries) {
    if (e === UP || !pred(e)) continue
    if (on) selected.add(e.n)
    else selected.delete(e.n)
  }
  this.setPanel(this.state.active, { selected })
}

export function activate(this: Store, side: Side): void {
  if (this.state.active === side) return
  this.closeQuick()
  this.set({ active: side })
  this.scheduleSelection()
  this.syncShell()
}

/**
 * What an item menu acts on ([] = the panel's folder, for ".."; null = nothing).
 * - Mouse (index = the clicked row): an unselected item becomes the only target (selection cleared,
 *   cursor moved), so $sel means what was clicked; a selected one targets the selection.
 * - Keyboard (index undefined): the selection if there is one, else the item at the cursor, as F5/F8 do.
 */
export function menuTargets(this: Store, side: Side, index?: number): Entry[] | null {
  this.endFolderTarget()
  this.activate(side)
  const p = this.state[side]
  if (index === undefined) {
    if (p.selected.size > 0) return p.entries.filter((x) => p.selected.has(x.n))
    const e = p.entries[p.cursor]
    return !e ? null : e === UP ? [] : [e]
  }
  const e = p.entries[index]
  if (!e) return null
  if (e === UP) return []
  if (!p.selected.has(e.n)) this.setPanel(side, { selected: new Set(), cursor: index })
  else if (p.cursor !== index) this.setPanel(side, { cursor: index })
  const cur = this.state[side]
  return cur.selected.size > 0 ? cur.entries.filter((x) => cur.selected.has(x.n)) : [e]
}

/** How long the item menu waits for the clicked folders' tags before it opens without their entries. */
const MENU_TAGS_MS = 500
/** With more folders than this the item menu does not ask for their tags. */
const MENU_TAGS_MAX = 50

/**
 * The keys.ps1 item menu at (x, y); index = the right-clicked row, undefined from the keyboard. On folders it has the
 * -Tag entries of the panel's folder and of the clicked folders themselves (a repository's root, #327); only when an
 * entry needs a tag the panel's folder lacks are they asked for, else it opens at once.
 */
export async function openContextMenu(this: Store, side: Side, index: number | undefined, x: number, y: number): Promise<void> {
  const token = ++this.menuToken
  const targets = this.menuTargets(side, index)
  if (!targets || targets.length === 0) return
  let ctx = this.keyContext
  const { path, provider } = this.state[side]
  const want = provider === 'FileSystem' && targets.length <= MENU_TAGS_MAX ? missingTags(this.state.keysDef?.menu ?? [], targets, ctx) : []
  if (want.length > 0) {
    const tags = await ownTags(targets.map((t) => joinPath(path, t.n)), want)
    // The user went on meanwhile: another menu, a dialog, another panel, folder or item.
    const s = this.state
    if (token !== this.menuToken || s.active !== side || s[side].path !== path || s.dialog || s.list || s.goto || s.contextMenu) return
    const now = this.menuTargets(side)
    if (now?.length !== targets.length || now.some((t, i) => t.n !== targets[i].n)) return
    if (tags.length > 0) ctx = { ...ctx, tags: unionTags(ctx.tags, tags) }
  }
  this.showItemMenu(targets, ctx, x, y)
}

/** Those of the wanted tags that all these folders have; none when the answer fails or takes too long. */
async function ownTags(paths: string[], tags: string[]): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const late = new Promise<string[]>((resolve) => (timer = setTimeout(() => resolve([]), MENU_TAGS_MS)))
    return await Promise.race([window.pc.request('folderTags', { paths, tags }).then((r) => r.tags), late])
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/** Shows the item menu's entries for these items in this context; their commands run in it too. */
export function showItemMenu(
  this: Store,
  targets: Entry[],
  ctx: KeyContext,
  x: number,
  y: number,
  defs: PcMenuItem[] = this.state.keysDef?.menu ?? [],
  run: (m: PcMenuItem) => void = (m) => this.runBinding(m, ctx),
): void {
  const hints = keyHints(this.keymap)
  const item = (m: PcMenuItem): ContextMenuItem =>
    m.separator
      ? { label: '', separator: true }
      : { label: m.title ?? '', hint: m.action ? hints.get(m.action) : undefined, run: () => run(m) }
  const items = menuFor(defs, targets, ctx).map((m) =>
    m.children ? { label: m.title ?? '', children: m.children.map(item) } : item(m),
  )
  if (items.length === 0) return this.flash('No menu entries for this item (keys.ps1: Add-PcMenuItem)')
  this.set({ contextMenu: { x, y, items } })
}

/**
 * The keys.ps1 item menu of the panel's own folder (right click on its path): the entries a right click on the folder
 * shows in its parent, without those that make no sense on the open folder. They act on that folder alone
 * (folderTarget); the panel's cursor and selection stay.
 */
export function openPathMenu(this: Store, side: Side, x: number, y: number): void {
  this.closeContextMenu()
  this.activate(side)
  const p = this.state[side]
  if (!p.path) return
  // An item menu still waiting for its folders' tags does not open over this one.
  this.menuToken++
  const f = folderItem(p)
  // As in the parent folder, with the folder's own tags (a repository's).
  const ctx: KeyContext = { provider: f.panel.provider, path: p.parent ?? '', tags: p.tags }
  this.folderTarget = { ...f, side, chosen: false }
  this.scheduleSelection()
  this.showItemMenu([f.entry], ctx, x, y, folderMenuDefs(this.state.keysDef?.menu ?? [], !p.parent), (m) => this.runOnFolder(m, ctx, x, y))
  if (!this.state.contextMenu) this.endFolderTarget()
}

/** An entry chosen in the path's item menu: runs on the panel's folder. */
export function runOnFolder(this: Store, m: PcMenuItem, ctx: KeyContext, x: number, y: number): void {
  const f = this.folderTarget
  if (!f) return
  f.chosen = true
  const { action } = m
  if (action !== undefined && (this.actions as Record<string, unknown>)[action] !== undefined) {
    // New folder: in the open folder, so from the panel as it is.
    if (action === 'mkdir' || action === 'shellMenu' || action === 'properties' || action === 'pathToCmd' || FROM_PARENT.has(action)) {
      this.endFolderTarget()
      if (action === 'mkdir') this.dispatch(action)
      else if (action === 'shellMenu') void this.openFolderMenu(f.side, x, y)
      else if (action === 'properties') void this.openFolderMenu(f.side, 0, 0, false, 'properties')
      else if (action === 'pathToCmd') this.putOnCommandLine(ps.cmdLineToken(f.path))
      else void this.inParent(f.side, () => this.dispatch(action))
      return
    }
    // Actions take their targets when they start (their dialogs keep them), so only that part sees the folder.
    this.folderActing = true
    try {
      this.dispatch(action)
    } finally {
      this.folderActing = false
      this.endFolderTarget()
    }
    return
  }
  const b = action === undefined ? m : commandFor(this.state.keysDef?.commands ?? [], action, ctx)
  if (b?.script) {
    const done = (): void => {
      if (this.folderTarget === f) this.endFolderTarget()
    }
    return void this.run(b.script, { terminal: b.terminal, kind: b.silent ? 'silent' : 'typed' }).then(done)
  }
  this.endFolderTarget()
  // The prompt may be sent much later, when the selection is the panel's again: it names the folder itself.
  if (b?.prompt) return this.agentPrompt(`The selected item is ${ps.q(f.path)}. ${b.prompt}`, b.edit)
  if (action !== undefined) this.dispatch(action, ctx) // says why it cannot run
}

/** $sel, $selPaths and $cur are the panel's items again. */
export function endFolderTarget(this: Store): void {
  if (!this.folderTarget) return
  this.folderTarget = null
  this.scheduleSelection()
}

/** The context menu closed (DialogHost): if it was the path's and nothing was chosen, its folder is no longer the target. */
export function pathMenuClosed(this: Store): void {
  if (!this.folderTarget?.chosen) this.endFolderTarget()
}

/** Goes to the parent folder with the cursor on the folder left, then runs `then`; not if the parent does not show it. */
export async function inParent(this: Store, side: Side, then: () => void): Promise<void> {
  const { parent } = this.state[side]
  if (!parent) return this.flash('Not possible on a drive')
  const name = folderItem(this.state[side]).entry.n
  if (!(await this.load(side, parent, { focusName: name }))) return
  // A hidden folder is not listed: the cursor is on another item then.
  if (this.cursorEntry(side)?.n.toLowerCase() !== name.toLowerCase()) return this.flash(`${name} is not shown in ${parent}`)
  this.activate(side)
  then()
}

/**
 * The Windows (Explorer) context menu, with the same targets as openContextMenu (index undefined =
 * from the keyboard); on ".." it is the panel's folder. extended = Shift's extra verbs. Rename is
 * done in place by the app. With verb ("properties") no menu is shown and that verb runs on the targets.
 */
export async function openShellMenu(this: Store, side: Side, index: number | undefined, x: number, y: number, extended = false, verb?: string): Promise<void> {
  this.closeContextMenu()
  if (this.state[side].provider !== 'FileSystem') {
    this.activate(side)
    return this.flash('The Windows menu is only available for files and folders')
  }
  const targets = this.menuTargets(side, index)
  if (!targets) return
  if (targets.length === 0) return this.openFolderMenu(side, x, y, extended, verb)
  const dir = this.state[side].path
  const r = await this.shellMenuFor(targets.map((t) => joinPath(dir, t.n)), x, y, extended, verb)
  if (r?.verb === 'rename' && !r.invoked) this.actions.rename()
}

/**
 * The Windows context menu of the panel's own folder (Shift+right click on its path, or the Windows menu on "..").
 * The cursor and the selection stay. Rename goes to the parent folder and renames the folder there.
 */
export async function openFolderMenu(this: Store, side: Side, x: number, y: number, extended = false, verb?: string): Promise<void> {
  this.closeContextMenu()
  this.activate(side)
  if (!this.state[side].path) return
  const { path, panel } = folderItem(this.state[side])
  if (panel.provider !== 'FileSystem') return this.flash('The Windows menu is only available for files and folders')
  const r = await this.shellMenuFor([path], x, y, extended, verb)
  if (r?.verb === 'rename' && !r.invoked) await this.inParent(side, () => this.actions.rename())
}

/** The Windows menu (or one verb) for file-system paths; the panels reread when a verb ran. */
export async function shellMenuFor(
  this: Store,
  paths: string[],
  x: number,
  y: number,
  extended = false,
  verb?: string,
): Promise<{ verb?: string | null; invoked?: boolean } | null> {
  try {
    const r = await window.pc.shellMenu(paths, x, y, extended, verb)
    if (r.invoked && r.verb?.toLowerCase() !== 'properties') this.actions.reread()
    return r
  } catch (err) {
    this.flash(`Windows menu: ${err instanceof Error ? err.message.replace(/^.*?Error: /, '') : String(err)}`)
    return null
  }
}

export function closeContextMenu(this: Store): void {
  if (this.state.contextMenu) this.set({ contextMenu: null })
}

export function commitRename(this: Store, newName: string): void {
  const side = this.state.active
  const p = this.state[side]
  const e = p.entries[p.cursor]
  this.setPanel(side, { renaming: false })
  if (!e || e === UP || !newName || newName === e.n) return
  this.pendingFocus[side] = newName
  const path = joinPath(p.path, e.n)
  this.releaseIndex([path], () => void this.run(p.provider === 'Archive' ? ps.archiveRenameCmd(path, newName) : ps.renameCmd(path, newName)))
}

export function cancelRename(this: Store): void {
  this.setPanel(this.state.active, { renaming: false })
}

/** A column header click or Ctrl+F3…F6: a new column sorts ascending, the same column again reverses it. */
export function sortBy(this: Store, key: SortKey, side: Side = this.state.active): void {
  const p = this.state[side]
  if (p.view === 'usage') return this.usageSortBy(key, side)
  const sort = nextSort(p.sort, key)
  const name = p.entries[p.cursor]?.n
  const entries = this.arrange(p.raw, sort, p.parent, p.filter, side)
  this.setPanel(side, { sort, entries, cursor: Math.max(0, entries.findIndex((x) => x.n === name)) })
}
