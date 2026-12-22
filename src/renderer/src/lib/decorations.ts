// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Deferred decorations (API 1.7; #41, #197): what a listing's -Folder columns, colour rules and folder infos found,
// arriving after the listing as a decorate event, and how a reload keeps the last ones until the new ones come.

import type { DecorateEvent, Entry, FileStyle, PluginColumn } from '@shared/protocol'

/** The deferred columns' positions in Listing.columns (and so in Entry.c), by name. */
function deferredIndex(columns: readonly PluginColumn[]): Map<string, number> {
  const m = new Map<string, number>()
  columns.forEach((c, i) => {
    if (c.deferred) m.set(c.name, i)
  })
  return m
}

/**
 * The listing's entries with the event's cells and styles: the event is the whole answer, so deferred cells it
 * has none for become '' and styles it has none for go. Entries that do not change keep their object.
 */
export function applyDecorate(raw: readonly Entry[], columns: readonly PluginColumn[], e: DecorateEvent): Entry[] {
  const cols = deferredIndex(columns)
  const cells = new Map<number, Map<number, string>>()
  for (const [name, list] of Object.entries(e.columns)) {
    const at = cols.get(name)
    if (at === undefined) continue
    for (const [i, text] of list) {
      let row = cells.get(i)
      if (!row) cells.set(i, (row = new Map()))
      row.set(at, text)
    }
  }
  const styles = new Map<number, FileStyle>()
  for (const [i, k] of e.styles) {
    const st = e.palette[k]
    if (st) styles.set(i, st)
  }
  return raw.map((entry, i) => {
    const st = styles.get(i)
    let c = entry.c
    if (cols.size > 0) {
      const row = cells.get(i)
      const next = [...(entry.c ?? columns.map(() => ''))]
      for (const at of cols.values()) next[at] = row?.get(at) ?? ''
      if (!sameCells(next, entry.c)) c = next
    }
    if (c === entry.c && st === entry.st) return entry
    const out: Entry = { ...entry, c }
    if (st) out.st = st
    else delete out.st
    return out
  })
}

const sameCells = (a: readonly string[], b: readonly string[] | undefined): boolean =>
  !!b && a.length === b.length && a.every((x, i) => x === b[i])

/**
 * A reload of the same folder: until its decorate event comes, each entry keeps the previous listing's deferred
 * cells (of columns both listings have) and style, by name, so states do not flicker after every command.
 */
export function carryOver(
  prev: readonly Entry[],
  prevColumns: readonly PluginColumn[],
  next: readonly Entry[],
  nextColumns: readonly PluginColumn[],
): Entry[] {
  const byName = new Map(prev.map((e) => [e.n, e]))
  const from = deferredIndex(prevColumns)
  const pairs: [number, number][] = []
  for (const [name, at] of deferredIndex(nextColumns)) {
    const was = from.get(name)
    if (was !== undefined) pairs.push([was, at])
  }
  if (byName.size === 0 || (pairs.length === 0 && !prev.some((e) => e.st))) return [...next]
  return next.map((e) => {
    const old = byName.get(e.n)
    if (!old) return e
    let c = e.c
    if (pairs.length > 0 && old.c && e.c) {
      c = [...e.c]
      for (const [was, at] of pairs) c[at] = old.c[was] ?? ''
    }
    if (c === e.c && !old.st) return e
    const out: Entry = { ...e, c }
    if (old.st) out.st = old.st
    return out
  })
}

/** The same entries in `entries` (sorted, filtered, with "..") replaced by their new objects. */
export function remapEntries<T extends Entry>(entries: readonly T[], before: readonly Entry[], after: readonly Entry[]): T[] {
  const m = new Map<Entry, Entry>()
  before.forEach((e, i) => {
    if (after[i] !== e) m.set(e, after[i])
  })
  return m.size === 0 ? [...entries] : entries.map((e) => (m.get(e) as T | undefined) ?? e)
}

/** Tags of both lists, lower case, each once, in order. */
export function unionTags(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): string[] {
  const out: string[] = []
  for (const t of [...(a ?? []), ...(b ?? [])]) {
    const l = t.toLowerCase()
    if (l && !out.includes(l)) out.push(l)
  }
  return out
}

const TAG_COLORS = new Set(['yellow', 'orange', 'red', 'pink', 'purple', 'green', 'blue'])

/** A style's colour as CSS: design-system tags adapt to the theme, ANSI follows the terminal palette. */
export function fileColor(c: string | undefined): string | undefined {
  if (!c || c === 'default') return undefined
  if (TAG_COLORS.has(c)) return `var(--tag-${c})`
  const ansi = /^ansi:(\d{1,2})$/.exec(c)
  if (ansi && Number(ansi[1]) < 16) return `var(--ansi-${ansi[1]})`
  return /^#[0-9a-f]{6}$/i.test(c) ? c : undefined
}

/**
 * The colour that replaces a tag colour equal to the selection colour (app.css `:root[data-sel=…] .fc-…`): a
 * neighbour that is neither the selection colour nor the focus cyan. Kept here so a unit test checks it.
 */
export const SELECTION_SWAP: Readonly<Record<string, string>> = {
  yellow: 'orange',
  orange: 'yellow',
  red: 'pink',
  pink: 'red',
  purple: 'pink',
  green: 'yellow',
  blue: 'purple',
}

/**
 * Class names and style for an entry's name. A tag colour is a class (`fc-<tag>`, its value in app.css), so it can
 * be swapped when it is the selection colour; ANSI and hex colours go in --fc.
 */
export function fileStyleProps(st: FileStyle | undefined): { className: string; style?: Record<string, string> } {
  if (!st) return { className: '' }
  const color = fileColor(st.c)
  const tag = st.c && TAG_COLORS.has(st.c) ? st.c : ''
  const cls = [color ? 'has-fc' : '', tag ? `fc-${tag}` : '', st.b ? 'fs-b' : '', st.i ? 'fs-i' : '', st.d ? 'fs-d' : '', st.s ? 'fs-s' : '']
    .filter(Boolean)
    .join(' ')
  return color && !tag ? { className: cls, style: { '--fc': color } } : { className: cls }
}
