// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { isBelowArchive, isInsideArchive } from '@shared/archives'
import type { DateFormat, Entry, FormatColumn } from '@shared/protocol'
import { dateTimeFormatter, formatWidth } from './dateFormat'

export type SortKey = 'name' | 'ext' | 'size' | 'time'
export interface SortSpec {
  key: SortKey
  desc: boolean
}

/** Sorting by a column: ascending first, the same column again toggles the direction. */
export function nextSort(current: SortSpec, key: SortKey): SortSpec {
  return { key, desc: current.key === key ? !current.desc : false }
}

/** The ".." row. Never selectable. */
export const UP: Entry = { n: '..', d: true, s: -1, m: 0, a: '' }

/** A path's folder and last part: "C:\a\b.txt" → ["C:\a", "b.txt"], "C:\a" → ["C:\", "a"], "HKCU:\x" → ["HKCU:\", "x"]. */
export function splitPath(p: string): [string, string] {
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'))
  if (i < 0) return ['', t]
  let dir = t.slice(0, i)
  if (dir.endsWith(':') || dir.endsWith('::')) dir += '\\'
  return [dir, t.slice(i + 1)]
}

/**
 * What a Show-PcList item is for the commands: "Archive" for a path that continues past an archive's name (an
 * entry; the archive itself is a file), "FileSystem" for a drive or UNC path, else the list's provider. shown: the
 * archives the panels show, which may have any name (app.jar).
 */
export function itemProvider(path: string, listProvider: string, shown: readonly string[] = []): string {
  if (isInsideArchive(path) || (isBelowArchive(path, shown) && !shown.some((a) => samePath(a, path)))) return 'Archive'
  if (/^([a-z]:[\\/]|\\\\)/i.test(path)) return 'FileSystem'
  return listProvider === 'Archive' || listProvider === 'FileSystem' ? '' : listProvider
}

/** The list popup shows a Folder column when its items come from more than one folder. */
export function listShowsFolder(items: readonly { p: string }[]): boolean {
  let first: string | null = null
  for (const it of items) {
    if (!it.p) continue
    const dir = splitPath(it.p)[0].toLowerCase()
    if (first === null) first = dir
    else if (dir !== first) return true
  }
  return false
}

/** Format view: the column holding the item names (".." goes there), else one labelled Name, else the first. */
export function formatNameColumn(cols: readonly FormatColumn[], entries: readonly Entry[]): number {
  const e = entries.find((x) => x !== UP && x.f)
  const byValue = e?.f ? e.f.findIndex((c) => c.toLowerCase() === e.n.toLowerCase()) : -1
  if (byValue >= 0) return byValue
  return Math.max(0, cols.findIndex((c) => /name/i.test(c.label)))
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function splitExt(e: Entry): [string, string] {
  if (e.d) return [e.n, '']
  const i = e.n.lastIndexOf('.')
  if (i <= 0) return [e.n, '']
  return [e.n.slice(0, i), e.n.slice(i + 1)]
}

/**
 * The built-in columns of the normal view that nothing in this folder fills, as letters: e (Ext), s (Size),
 * t (Date), a (Attr). Only outside the file system (a plugin drive's services, say), where whole columns stay
 * empty; on disk the columns never move. Folders count as filling Size (<DIR>). An empty folder hides nothing.
 */
export function emptyColumns(entries: readonly Entry[], provider: string): string {
  if (provider === 'FileSystem') return ''
  let any = false
  let ext = false
  let size = false
  let time = false
  let attr = false
  for (const e of entries) {
    if (e === UP || e.n === '..') continue
    any = true
    if (!ext && splitExt(e)[1]) ext = true
    if (!size && (e.d || e.s >= 0)) size = true
    if (!time && e.m > 0) time = true
    if (!attr && e.a.replace('a', '')) attr = true
    if (ext && size && time && attr) return ''
  }
  if (!any) return ''
  return (ext ? '' : 'e') + (size ? '' : 's') + (time ? '' : 't') + (attr ? '' : 'a')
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
        // Folders have no size (-1, so by name), unless their listing gave one (a plugin drive's).
        c = a.s - b.s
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

/**
 * The selected names in the panel's order (as shown), so $sel/$selPaths follow what the user sees: a counter in a
 * multi-rename numbers them top to bottom. Names not among the entries (hidden by a filter) follow, as selected.
 */
export function selectedInOrder(entries: readonly Entry[], selected: ReadonlySet<string>): string[] {
  if (selected.size < 2) return [...selected]
  const shown = entries.filter((e) => selected.has(e.n)).map((e) => e.n)
  if (shown.length === selected.size) return shown
  const seen = new Set(shown)
  return [...shown, ...[...selected].filter((n) => !seen.has(n))]
}

export function joinPath(dir: string, name: string): string {
  if (dir.endsWith('\\') || dir.endsWith('/')) return dir + name
  return dir + '\\' + name
}

/** The folder a file path is in (`C:\a\b.txt` → `C:\a`, `C:\b.txt` → `C:\`); null without one. */
export function folderOf(path: string): string | null {
  const i = path.replace(/[\\/]+$/, '').search(/[\\/][^\\/]*$/)
  if (i <= 0) return null
  const dir = path.slice(0, i)
  return /^[A-Za-z]:$/.test(dir) ? dir + '\\' : dir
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

/** The exact size for a tooltip, grouped like the status bar: "1 234 567 bytes" (no size: undefined). */
export function exactSize(bytes: number | null | undefined): string | undefined {
  if (bytes == null || bytes < 0) return undefined
  return `${formatBytes(bytes)} ${bytes === 1 ? 'byte' : 'bytes'}`
}

/** mouseenter handler: a cell whose text is cut off gets the full text (or `full`) as its tooltip. */
export function titleIfCut(el: HTMLElement, full?: string): void {
  if (el.scrollWidth > el.clientWidth) el.title = full ?? el.textContent ?? ''
  else el.removeAttribute('title')
}

/** Thousands separators, like TC's status bar. */
export function formatBytes(bytes: number): string {
  return Math.max(0, bytes).toLocaleString('en-US').replace(/,/g, ' ')
}

/** A size with its unit; below 0 it is not known (the start of a large compressed file). */
export function sizeText(bytes: number): string {
  return bytes < 0 ? 'Size not known' : `${formatBytes(bytes)} B`
}

const pad = (n: number): string => (n < 10 ? '0' + n : String(n))
/** yyyy-MM-dd HH:mm, whatever the regional format (the agent's tool results). */
export function formatIsoTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

let localTime: (ms: number) => string = formatIsoTime
let localWidth = 16
/** The session's regional format (from the bridge's hello): the Date column shows it from now on. */
export function setDateFormat(f: DateFormat): void {
  localTime = dateTimeFormatter(f)
  localWidth = formatWidth(f)
}
/** A list's Date column: the Windows regional short date and time (ISO until the bridge said). */
export function formatTime(ms: number): string {
  return localTime(ms)
}
/** The widest Date text in characters, for the column's width. */
export const dateWidth = (): number => localWidth

export type QuickMode = 'filter' | 'search'

/**
 * Pattern of the panel's quick filter (Ctrl+S) and quick search (Alt+<character>). Case-insensitive; "*" and "?"
 * are wildcards, ";" separates alternatives, spaces are literal (file names have them).
 * - filter: without wildcards the text matches anywhere in the name ("rep" → report.txt);
 *   with wildcards the mask must match the whole name ("*.txt").
 * - search: the name must start with the text, so "*" is needed to search inside names ("*port").
 * Returns null for empty text: no filter / nothing to find.
 */
export function quickPattern(text: string, mode: QuickMode): RegExp | null {
  const parts = text.split(';').filter((p) => p.length > 0)
  if (parts.length === 0) return null
  const body = parts
    .map((p) => {
      const glob = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
      if (mode === 'search') return `${glob}.*`
      return /[*?]/.test(p) ? glob : `.*${glob}.*`
    })
    .join('|')
  return new RegExp(`^(?:${body})$`, 'is')
}

/** Next entry index (from `start`, wrapping, in direction `step`) whose name matches; -1 if none. */
export function findMatch(entries: Entry[], re: RegExp, start: number, step: 1 | -1): number {
  const n = entries.length
  for (let i = 0; i < n; i++) {
    const k = (((start + i * step) % n) + n) % n
    const e = entries[k]
    if (e !== UP && re.test(e.n)) return k
  }
  return -1
}

/** Indices from `from` to `to`, both included, in either direction (Shift+click range selection). */
export function indexRange(from: number, to: number): number[] {
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const out: number[] = []
  for (let i = Math.max(0, lo); i <= hi; i++) out.push(i)
  return out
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
