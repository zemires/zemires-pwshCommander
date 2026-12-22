// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Show-PcList -Actions: keys for one list popup, laid over the keymap while it is open.
import type { ListAction, ListItem } from '@shared/protocol'
import { normalizeChord } from './keys'

/** The list's actions by normalized chord; a chord that is not one is left out, a later action of a chord wins. */
export function listActionMap(actions: readonly ListAction[] | undefined): Map<string, ListAction> {
  const m = new Map<string, ListAction>()
  for (const a of actions ?? []) {
    const c = normalizeChord(a.chord)
    if (c) m.set(c, a)
  }
  return m
}

/**
 * Show-PcList -Id: the cursor and selection for new items of the list that is open. The cursor stays on the item
 * of the same path (else at its index, clamped); selected items stay selected by path. Items without a path
 * keep neither.
 */
export function keepListPlace(
  old: { items: readonly ListItem[]; cursor: number; selected: ReadonlySet<number> },
  items: readonly ListItem[],
): { cursor: number; selected: Set<number> } {
  const index = new Map<string, number>()
  items.forEach((it, i) => {
    if (it.p && !index.has(it.p.toLowerCase())) index.set(it.p.toLowerCase(), i)
  })
  const at = (i: number): number | undefined => {
    const p = old.items[i]?.p
    return p ? index.get(p.toLowerCase()) : undefined
  }
  const cursor = at(old.cursor) ?? Math.max(0, Math.min(old.cursor, items.length - 1))
  const selected = new Set<number>()
  for (const i of old.selected) {
    const j = at(i)
    if (j !== undefined) selected.add(j)
  }
  return { cursor, selected }
}