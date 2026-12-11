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
