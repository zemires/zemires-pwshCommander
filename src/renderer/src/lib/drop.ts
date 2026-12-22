// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Files dropped on a panel: which of them can go to the destination folder. Pure, unit-tested in lib.test.ts.

export interface DropPlan {
  /** Display names (the last path segment) of the items to copy/move. */
  names: string[]
  /** Their full paths. */
  paths: string[]
  /** Paths left out: already in the destination, or a folder dropped into itself or below it. */
  skipped: string[]
}

const trim = (p: string): string => p.replace(/[\\/]+$/, '')
const norm = (p: string): string => trim(p).replace(/\//g, '\\').toLowerCase()

/** The folder holding a path ("" for a root). */
export function parentOf(path: string): string {
  const p = trim(path)
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
  return i < 0 ? '' : p.slice(0, i)
}

export function baseName(path: string): string {
  const p = trim(path)
  return p.slice(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')) + 1)
}

export type DropEffect = 'copy' | 'move' | 'link'

/** Whether a drag's `effectAllowed` permits an effect ('all' and 'uninitialized' permit every one). */
export function allowsEffect(effectAllowed: string, effect: DropEffect): boolean {
  if (effectAllowed === 'all' || effectAllowed === 'uninitialized') return true
  return effectAllowed.toLowerCase().includes(effect)
}

/**
 * The drop effect to answer a drag with, or null to refuse it. The effect must be one the source allows,
 * or the drop is refused (the no-drop cursor): Explorer allows copy and move, Electron's own file drags copy
 * and link, and some apps offering virtual files (a document, a mail) move only. `want` first, then copy,
 * then move unless `noMove` (a move tells the source to delete its item), then link.
 */
export function dropEffectFor(effectAllowed: string, want: DropEffect, noMove = false): DropEffect | null {
  const order: DropEffect[] = [want, 'copy', 'move', 'link']
  return order.find((e) => !(noMove && e === 'move') && allowsEffect(effectAllowed, e)) ?? null
}

/** The confirmation's title for a drop of virtual files: "Save "a.pdf"", "Save 2 attachments", "Move "a.msg"". */
export function virtualDropTitle(names: string[], move = false): string {
  const verb = move ? 'Move' : 'Save'
  return names.length === 1 ? `${verb} "${names[0]}"` : `${verb} ${names.length} attachments`
}

/** The paths of a shared drop's items in the session: `Drop:\<id>\<name>` (names as the session made them safe). */
export function virtualPaths(id: number, names: string[]): string[] {
  return names.map((n) => `Drop:\\${id}\\${n}`)
}

/** What lies under a dragging pointer: a panel (and the folder row there, -1 for none) or the terminal. */
export type DropHit = { target: 'panel'; side: 'left' | 'right'; canDrop: boolean; row: number } | { target: 'terminal' } | null

/** The feedback while dragging: the panel (row, move badge) or the terminal that would take the drop. */
export type DropHover = { target: 'panel'; side: 'left' | 'right'; row: number; move: boolean } | { target: 'terminal' }

/**
 * The effect to answer a drag over `hit` with (null: refuse) and the feedback to show. Panels (file system and zip)
 * take files and virtual files, Shift moving where the source allows it (or moving when it allows nothing else);
 * the terminal takes paths only, never by move (that tells the source to delete its item).
 */
export function dropHoverFor(
  hit: DropHit,
  kind: 'files' | 'virtual',
  effectAllowed: string,
  shift: boolean,
): { effect: DropEffect | null; hover: DropHover | null } {
  if (hit?.target === 'panel' && hit.canDrop) {
    const effect = dropEffectFor(effectAllowed, shift ? 'move' : 'copy')
    if (!effect) return { effect: null, hover: null }
    const move = shift || dropEffectFor(effectAllowed, 'copy') === 'move'
    return { effect, hover: { target: 'panel', side: hit.side, row: hit.row, move } }
  }
  if (hit?.target === 'terminal' && kind === 'files') {
    const effect = dropEffectFor(effectAllowed, 'copy', true)
    return effect ? { effect, hover: { target: 'terminal' } } : { effect: null, hover: null }
  }
  return { effect: null, hover: null }
}

export function sameHover(a: DropHover | null, b: DropHover | null): boolean {
  if (a === null || b === null) return a === b
  if (a.target === 'terminal' || b.target === 'terminal') return a.target === b.target
  return a.side === b.side && a.row === b.row && a.move === b.move
}

/** Splits dropped paths into those that can go into `dest` and those that cannot. */
export function planDrop(paths: string[], dest: string): DropPlan {
  const d = norm(dest)
  const plan: DropPlan = { names: [], paths: [], skipped: [] }
  for (const path of paths) {
    const p = norm(path)
    const name = baseName(path)
    // Already there (same folder), or the destination is the item itself or inside it.
    if (!name || norm(parentOf(path)) === d || d === p || d.startsWith(p + '\\')) plan.skipped.push(path)
    else {
      plan.names.push(name)
      plan.paths.push(path)
    }
  }
  return plan
}
