// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { indexRange } from './entries'

/**
 * The cursor and selection of a list of items, shared by the panels (selection by name, ".." not
 * selectable) and the list popup (selection by index). Pure: every function returns the new value and
 * leaves applying it to the caller.
 */
export interface CursorModel<K> {
  /** Number of items. */
  count: number
  cursor: number
  selected: ReadonlySet<K>
  /** The selection key of item i; undefined when it cannot be selected ("..") or does not exist. */
  key: (i: number) => K | undefined
}

/** Cursor keys: where cursorUp…end take the cursor (before clamping); page = rows per page. */
export type CursorMove = 'cursorUp' | 'cursorDown' | 'cursorLeft' | 'cursorRight' | 'pageUp' | 'pageDown' | 'home' | 'end'

/**
 * The index a cursor key moves to, not clamped (`clampCursor` does that). page = rows per page; cols = items per
 * row: 1 in a list (Left/Right do nothing there), more in the gallery's grid, where Up/Down and PgUp/PgDn keep the
 * column, stop at the first row, and going down past the last full row lands on the last item.
 */
export function moveTarget(move: CursorMove, cursor: number, count: number, page: number, cols = 1): number {
  const down = (rows: number): number => {
    const to = cursor + rows * cols
    if (to < count) return to
    // Past the end: the last row's item in this column, else the last item when it is on a later row.
    const lastRow = Math.floor((count - 1) / cols)
    const sameColumn = lastRow * cols + (cursor % cols)
    if (sameColumn < count && sameColumn > cursor) return sameColumn
    return Math.floor(cursor / cols) < lastRow ? count - 1 : cursor
  }
  const up = (rows: number): number => {
    const to = cursor - rows * cols
    return to >= 0 ? to : cursor % cols
  }
  switch (move) {
    case 'cursorUp':
      return cols === 1 ? cursor - 1 : up(1)
    case 'cursorDown':
      return cols === 1 ? cursor + 1 : down(1)
    case 'cursorLeft':
      return cols === 1 ? cursor : cursor - 1
    case 'cursorRight':
      return cols === 1 ? cursor : Math.min(count - 1, cursor + 1)
    case 'pageUp':
      return cols === 1 ? cursor - page : up(Math.max(1, page))
    case 'pageDown':
      return cols === 1 ? cursor + page : down(Math.max(1, page))
    case 'home':
      return 0
    case 'end':
      return count - 1
  }
}

/** Keeps an index inside the list (0 for an empty list). */
export function clampCursor(to: number, count: number): number {
  return Math.max(0, Math.min(count - 1, to))
}

/** Toggles the item at index; null when it cannot be selected. */
export function toggleAt<K>(m: CursorModel<K>, index: number): Set<K> | null {
  const k = m.key(index)
  if (k === undefined) return null
  const selected = new Set(m.selected)
  if (selected.has(k)) selected.delete(k)
  else selected.add(k)
  return selected
}

/** The selection plus the items from `from` to `to` (both included, unselectable ones skipped). */
export function selectRange<K>(m: CursorModel<K>, from: number, to: number): Set<K> {
  const selected = new Set(m.selected)
  for (const i of indexRange(from, Math.min(to, m.count - 1))) {
    const k = m.key(i)
    if (k !== undefined) selected.add(k)
  }
  return selected
}

/**
 * Shift+Home/End/PgUp/PgDn: selects from the cursor item to `index` (clamped) and moves the cursor
 * there; null for an empty list.
 */
export function selectTo<K>(m: CursorModel<K>, index: number): { cursor: number; selected: Set<K> } | null {
  if (m.count === 0) return null
  const cursor = clampCursor(index, m.count)
  return { cursor, selected: selectRange(m, m.cursor, cursor) }
}

/** Every selectable item. */
export function allKeys<K>(m: CursorModel<K>): Set<K> {
  const all = new Set<K>()
  for (let i = 0; i < m.count; i++) {
    const k = m.key(i)
    if (k !== undefined) all.add(k)
  }
  return all
}

/** The selectable items that are not selected. */
export function invertSelection<K>(m: CursorModel<K>): Set<K> {
  const selected = new Set<K>()
  for (let i = 0; i < m.count; i++) {
    const k = m.key(i)
    if (k !== undefined && !m.selected.has(k)) selected.add(k)
  }
  return selected
}
