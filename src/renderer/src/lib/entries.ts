import type { Entry } from '@shared/protocol'

export type SortKey = 'name' | 'ext' | 'size' | 'time'
export interface SortSpec {
  key: SortKey
  desc: boolean
}

/** The ".." row. Never selectable. */
export const UP: Entry = { n: '..', d: true, s: -1, m: 0, a: '' }

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function splitExt(e: Entry): [string, string] {
  if (e.d) return [e.n, '']
  const i = e.n.lastIndexOf('.')
  if (i <= 0) return [e.n, '']
  return [e.n.slice(0, i), e.n.slice(i + 1)]
}

/** Directories first (always by name ascending unless sorting by time/name desc), then files by the sort key. */
export function sortEntries(items: Entry[], sort: SortSpec, showHidden: boolean): Entry[] {
  const list = showHidden ? items.slice() : items.filter((e) => !e.a.includes('h'))
  const dir = sort.desc ? -1 : 1
  const byName = (a: Entry, b: Entry): number => collator.compare(a.n, b.n)
  list.sort((a, b) => {
    if (a.d !== b.d) return a.d ? -1 : 1
    let c = 0
    switch (sort.key) {
      case 'name':
        c = byName(a, b)
        break
      case 'ext':
        c = a.d ? 0 : collator.compare(splitExt(a)[1], splitExt(b)[1])
        break
      case 'size':
        c = a.d ? 0 : a.s - b.s
        break
      case 'time':
        c = a.m - b.m
        break
    }
    if (c === 0) return byName(a, b) * (sort.key === 'name' ? dir : 1)
    return c * dir
  })
  return list
}

export function joinPath(dir: string, name: string): string {
  if (dir.endsWith('\\') || dir.endsWith('/')) return dir + name
  return dir + '\\' + name
}

/** Normalised for comparisons between panel paths and shell locations. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

export function formatSize(bytes: number): string {
  if (bytes < 0) return ''
  if (bytes < 1024) return `${bytes}`
  const units = ['k', 'M', 'G', 'T']
  let v = bytes / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`
}

/** Thousands separators, like TC's status bar. */
export function formatBytes(bytes: number): string {
  return Math.max(0, bytes).toLocaleString('en-US').replace(/,/g, ' ')
}

const pad = (n: number): string => (n < 10 ? '0' + n : String(n))
export function formatTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * TC-style select masks: "*.txt *.md" or "*.txt;*.md". "?" = one char. Case-insensitive.
 * A mask without wildcards matches as a substring-free exact name.
 */
export function maskToRegExp(mask: string): RegExp {
  const parts = mask
    .split(/[;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return /^$/
  const body = parts
    .map((p) => p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'))
    .join('|')
  return new RegExp(`^(?:${body})$`, 'i')
}
