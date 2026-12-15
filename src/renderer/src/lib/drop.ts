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

/**
 * Splits dropped files into real ones (a path on disk) and virtual ones (no path: Outlook attachments, a
 * mail), which must be saved from their content.
 */
export function splitDrop<F>(files: F[], pathFor: (f: F) => string): { paths: string[]; virtual: F[] } {
  const out = { paths: [] as string[], virtual: [] as F[] }
  for (const f of files) {
    const p = pathFor(f)
    if (p) out.paths.push(p)
    else out.virtual.push(f)
  }
  return out
}

/** The confirmation's title for a drop holding virtual files: "Save "a.pdf"", "Save 2 attachments", "Copy 3 items". */
export function virtualDropTitle(virtualNames: string[], realCount: number): string {
  const n = virtualNames.length + realCount
  if (realCount > 0) return `Copy ${n} items`
  return n === 1 ? `Save "${virtualNames[0]}"` : `Save ${n} attachments`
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
