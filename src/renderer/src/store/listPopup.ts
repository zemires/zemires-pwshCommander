// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { ListAction, ListItem } from '@shared/protocol'
import { isArchiveName } from '@shared/archives'
import { formatModel, type ColumnTarget } from '../lib/columnModel'
import { itemProvider, listShowsFolder, splitPath } from '../lib/entries'
import { formatKey, formatTitle, listColumns } from '../lib/formatLayout'
import type { CursorModel, CursorMove } from '../lib/cursor'
import * as cursorModel from '../lib/cursor'
import * as ps from '../lib/ps'
import { isShortcut } from '../lib/shortcut'
import type { ContextMenuItem, ListPopup, RunStart } from './types'
import type { Store } from './index'

/** The Show-PcList popup (Find Files results): its cursor, selection and commands. */

export function setList(this: Store, patch: Partial<ListPopup>): void {
  const l = this.state.list
  if (!l) return
  this.set({ list: { ...l, ...patch } })
  if (patch.cursor !== undefined || patch.selected !== undefined || patch.items !== undefined) this.scheduleSelection()
}

export function closeList(this: Store): void {
  if (!this.state.list) return
  this.set({ list: null })
  this.scheduleSelection()
}

/** The popup's column layout: the format view's of its provider and type (#198). */
export function listColumnTarget(this: Store): ColumnTarget {
  const l = this.state.list
  const { type, columns, nameCol } = listColumns(l?.format ?? null)
  return {
    setting: 'formatColumns',
    key: formatKey(l?.provider ?? '', type),
    title: type ? formatTitle(type) : 'Columns: list',
    model: formatModel(columns, Math.max(0, nameCol), listShowsFolder(l?.items ?? [])),
  }
}

/** The popup's cursor and selection for lib/cursor: selection by index. */
export function listModel(this: Store, l: ListPopup): CursorModel<number> {
  return { count: l.items.length, cursor: l.cursor, selected: l.selected, key: (i) => (l.items[i] ? i : undefined) }
}

export function listMove(this: Store, to: number): void {
  const l = this.state.list
  if (l) this.setList({ cursor: cursorModel.clampCursor(to, l.items.length) })
}

export function listToggle(this: Store, index: number): void {
  const l = this.state.list
  const selected = l && cursorModel.toggleAt(this.listModel(l), index)
  if (selected) this.setList({ selected })
}

/** Ctrl+click toggles the item; Shift+click selects from the cursor item to the clicked one. */
export function listClick(this: Store, index: number, toggle: boolean, range = false): void {
  const l = this.state.list
  if (range && l && l.items.length > 0) this.setList({ selected: cursorModel.selectRange(this.listModel(l), l.cursor, index) })
  this.listMove(index)
  if (toggle && !range) this.listToggle(index)
}

/** Shift+Home/End/PgUp/PgDn in the popup: selects from the cursor item to `index` and moves there. */
export function listSelectTo(this: Store, index: number): void {
  const l = this.state.list
  const r = l && cursorModel.selectTo(this.listModel(l), index)
  if (r) this.setList({ selected: r.selected, cursor: r.cursor })
}

/** The selected items, or the item at the cursor. */
export function listTargets(this: Store): ListItem[] {
  const l = this.state.list
  if (!l) return []
  if (l.selected.size > 0) return [...l.selected].sort((a, b) => a - b).flatMap((i) => (l.items[i] ? [l.items[i]] : []))
  const c = l.items[l.cursor]
  return c ? [c] : []
}

/** What the commands treat an item as: an archive's entry, a file-system item, or the list's provider. */
export function listProvider(this: Store, items: ListItem[]): string {
  const l = this.state.list
  const kinds = new Set(items.map((it) => itemProvider(it.p, l?.provider ?? '', this.shownArchives())))
  if (kinds.size === 1) return [...kinds][0]
  return kinds.has('Archive') && kinds.has('FileSystem') && kinds.size === 2 ? 'Archive' : ''
}

/** Items the commands can act on; flashes when none has a path (processes, numbers…). */
export function listPathTargets(this: Store): ListItem[] {
  const t = this.listTargets().filter((it) => it.p)
  if (t.length === 0) this.flash('These items have no path to act on')
  return t
}

/** Ctrl+Enter: the active panel goes to the item's folder with the cursor on it, and the popup closes. */
export function listGoTo(this: Store): void {
  const it = this.state.list?.items[this.state.list.cursor]
  if (!it?.p) return
  const [dir, leaf] = splitPath(it.p)
  if (!dir) return
  this.closeList()
  this.setFocus('panel')
  void this.load(this.state.active, dir, { focusName: leaf })
}

/** Runs a command on list items; a successful move or delete takes them out of the list. start: see runOnSelection. */
export function listRun(this: Store, script: string, items: ListItem[], drop: boolean, start: RunStart): void {
  void this.run(script, { start }).then((ok) => {
    const l = this.state.list
    if (!ok || !l) return
    if (!drop) return this.setList({ selected: new Set() })
    const gone = new Set(items)
    const rest = l.items.filter((it) => !gone.has(it))
    this.setList({ items: rest, selected: new Set(), cursor: Math.min(l.cursor, Math.max(0, rest.length - 1)) })
  })
}

/** A UI action id (from the keymap) on the list popup; false when it means nothing there. */
export function listAction(this: Store, action: string): boolean {
  const l = this.state.list
  if (!l) return false
  const cur = l.items[l.cursor]
  const target = (move: CursorMove): number => cursorModel.moveTarget(move, l.cursor, l.items.length, this.listPage)
  switch (action) {
    case 'cursorUp':
    case 'cursorDown':
    case 'pageUp':
    case 'pageDown':
    case 'home':
    case 'end':
      this.listMove(target(action))
      return true
    case 'toggleSelect':
    case 'toggleSelectSize':
    case 'selectDown':
      this.listToggle(l.cursor)
      this.listMove(l.cursor + 1)
      return true
    case 'selectUp':
      this.listToggle(l.cursor)
      this.listMove(l.cursor - 1)
      return true
    case 'selectPageUp':
      this.listSelectTo(target('pageUp'))
      return true
    case 'selectPageDown':
      this.listSelectTo(target('pageDown'))
      return true
    case 'selectHome':
      this.listSelectTo(target('home'))
      return true
    case 'selectEnd':
      this.listSelectTo(target('end'))
      return true
    case 'selectAll':
      this.setList({ selected: cursorModel.allKeys(this.listModel(l)) })
      return true
    case 'deselectAll':
      this.setList({ selected: new Set() })
      return true
    case 'invertSelection':
      this.setList({ selected: cursorModel.invertSelection(this.listModel(l)) })
      return true
    case 'open':
      this.listOpen()
      return true
    case 'view':
    case 'viewWindow': {
      if (!cur?.p || cur.d) return true
      const provider = itemProvider(cur.p, l.provider, this.shownArchives())
      if (provider === 'FileSystem') this.noteOpened(cur.p)
      this.viewPath(cur.p, provider, cur.s, l.find, action === 'viewWindow')
      return true
    }
    case 'explain':
      this.explain()
      return true
    case 'edit': {
      if (!cur?.p || cur.d) return true
      if (itemProvider(cur.p, l.provider, this.shownArchives()) !== 'FileSystem') {
        this.flash('Only files on disk can be edited')
        return true
      }
      const c = this.state.config
      this.noteOpened(cur.p)
      this.run(ps.editCmd(c.editor, cur.p), { terminal: c.editorInTerminal })
      return true
    }
    case 'copy':
    case 'move': {
      const items = this.listPathTargets()
      if (items.length === 0) return true
      const names = items.map((it) => splitPath(it.p)[1])
      const paths = items.map((it) => it.p)
      const dest = this.panel()
      const start = this.startNow()
      this.transferDialog(action, names, ps.pathsArg(names, paths, false), { provider: this.listProvider(items) }, dest.path, dest, (script) =>
        this.releaseIndex(action === 'move' ? paths : [], () => this.listRun(script, items, action === 'move', start)),
      )
      return true
    }
    case 'delete':
    case 'deletePermanent': {
      const items = this.listPathTargets()
      if (items.length === 0) return true
      const names = items.map((it) => splitPath(it.p)[1])
      const start = this.startNow()
      this.removeDialog(this.permanentDelete(action === 'deletePermanent'), names, ps.pathsArg(names, items.map((it) => it.p), false), this.listProvider(items), (script) =>
        this.releaseIndex(items.map((it) => it.p), () => this.listRun(script, items, true, start)),
      )
      return true
    }
    case 'contextMenu':
    case 'shellMenu':
    case 'properties': {
      const row = document.querySelector('.list-popup .row.is-cursor')?.getBoundingClientRect()
      // A list with its own actions: they come first in its menu (the Windows menu is an entry there).
      if (action === 'contextMenu' && l.actions.size > 0) {
        this.listActionsMenu(row ? row.left + 24 : 100, row ? row.bottom : 100)
        return true
      }
      void this.listShellMenu(row ? row.left + 24 : 100, row ? row.bottom : 100, false, action === 'properties' ? 'properties' : undefined)
      return true
    }
    case 'columnsDialog':
      this.openColumnsDialog('list')
      return true
    case 'fitColumns':
      this.fitAllColumns('list')
      return true
    case 'resetColumns':
      this.changeColumns('list', () => [])
      return true
    default:
      return false
  }
}

/**
 * A Show-PcList action: its PowerShell is typed with $sel/$selPaths = the list's targets (Drop takes them out of
 * the list when it succeeds); an action id works on the list where it can, else as anywhere.
 */
export function listRunAction(this: Store, a: ListAction): void {
  if (a.script !== undefined) return this.listRun(a.script, this.listTargets(), a.drop, this.startNow())
  if (a.action && !this.listAction(a.action)) this.dispatch(a.action)
}

/** The menu of a list with actions: each action (its key as hint), then the Windows menu for files. */
export function listActionsMenu(this: Store, x: number, y: number): void {
  const l = this.state.list
  if (!l) return
  const items: ContextMenuItem[] = [...l.actions].map(([chord, a]) => ({ label: a.title, hint: chord, run: () => this.listRunAction(a) }))
  if (this.listProvider(this.listTargets()) === 'FileSystem') {
    items.push({ label: '', separator: true }, { label: 'Windows menu…', run: () => void this.listShellMenu(x, y) })
  }
  this.set({ contextMenu: { x, y, items } })
}

/** The Windows menu for the list's targets (files and folders only). */
export async function listShellMenu(this: Store, x: number, y: number, extended = false, verb?: string): Promise<void> {
  const items = this.listPathTargets()
  if (items.length === 0) return
  if (this.listProvider(items) !== 'FileSystem') {
    this.flash('The Windows menu is only available for files and folders')
    return
  }
  await this.shellMenuFor(items.map((it) => it.p), x, y, extended, verb)
}

/** Enter: a folder (or archive) opens in the active panel; a file opens like Enter in a panel. */
export function listOpen(this: Store): void {
  const l = this.state.list
  const it = l?.items[l.cursor]
  if (!l || !it) return
  if (!it.p) return this.flash('This item has no path')
  const provider = itemProvider(it.p, l.provider, this.shownArchives())
  if (it.d || (provider === 'FileSystem' && isArchiveName(it.p))) {
    this.closeList()
    this.setFocus('panel')
    void this.load(this.state.active, it.p)
    return
  }
  if (provider === 'Archive') return void this.run(ps.archiveOpenCmd(it.p))
  if (provider !== 'FileSystem') return this.listGoTo()
  const [dir, leaf] = splitPath(it.p)
  const { script, terminal } = ps.openCmd(leaf, dir)
  const run = (): void => void this.run(script, { terminal })
  if (!isShortcut(leaf)) {
    this.noteOpened(it.p)
    return run()
  }
  void this.openShortcut(it.p, run, () => {
    this.closeList()
    this.setFocus('panel')
  })
}
