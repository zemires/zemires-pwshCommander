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
export type CursorMove = 'cursorUp' | 'cursorDown' | 'pageUp' | 'pageDown' | 'home' | 'end'

/** The index a cursor key moves to, not clamped (`clampCursor` does that). */
export function moveTarget(move: CursorMove, cursor: number, count: number, page: number): number {
  switch (move) {
    case 'cursorUp':
      return cursor - 1
    case 'cursorDown':
      return cursor + 1
    case 'pageUp':
      return cursor - page
    case 'pageDown':
      return cursor + page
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
