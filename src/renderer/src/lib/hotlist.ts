// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The directory hotlist (Ctrl+D): the user's folders (config.hotlist), entries plugins and keys.ps1 add
// (Add-PcHotlistItem), and common folders the bridge finds (hotlistFolders op). Pure: the store adds the actions.

import type { HotlistFolder, HotlistItemsResult, PcHotlistItem } from '@shared/protocol'
import { samePath } from './entries'
import { TOOLBAR_ICONS, toolbarIcon, type ToolbarIcon } from './toolbar'

/** A row of the hotlist menu: a section heading, a note (loading, an error), or a folder to open. */
export type HotlistRow =
  | { kind: 'heading'; label: string }
  | { kind: 'note'; label: string }
  | { kind: 'path'; label: string; path: string; detail?: string; icon: ToolbarIcon }

/** Jump points into PowerShell's other providers. */
export const PROVIDER_FOLDERS: readonly HotlistFolder[] = [
  { group: 'Providers', name: 'HKCU:\\Software', path: 'HKCU:\\Software', icon: 'key' },
  { group: 'Providers', name: 'HKLM:\\SOFTWARE', path: 'HKLM:\\SOFTWARE', icon: 'key' },
  { group: 'Providers', name: 'Run (current user)', path: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', icon: 'play' },
  { group: 'Providers', name: 'Certificates (current user)', path: 'Cert:\\CurrentUser\\My', icon: 'shield' },
  { group: 'Providers', name: 'Environment variables', path: 'Env:\\', icon: 'hash' },
]

/** An icon by name (`TOOLBAR_ICONS`, case-insensitive) or a character; else the folder icon. */
export function hotlistIcon(name: string | null | undefined): ToolbarIcon {
  const n = name?.trim()
  if (!n) return { path: TOOLBAR_ICONS.folder }
  const shown = toolbarIcon({ title: '', icon: n })
  // toolbarIcon falls back to its generic icon for an unknown name: a folder shows the folder icon instead.
  return 'glyph' in shown || shown.path !== TOOLBAR_ICONS.code || n.toLowerCase() === 'code' ? shown : { path: TOOLBAR_ICONS.folder }
}

export function inHotlist(list: readonly string[], path: string): boolean {
  return list.some((p) => samePath(p, path))
}

/** The list with the folder added at the end, or removed when it is there (any spelling of it). */
export function toggleHotlist(list: readonly string[], path: string): { list: string[]; added: boolean } {
  if (inHotlist(list, path)) return { list: list.filter((p) => !samePath(p, path)), added: false }
  return { list: [...list, path], added: true }
}

export interface HotlistParts {
  /** config.hotlist */
  user: readonly string[]
  /** keys.ps1 / plugin entries (Add-PcHotlistItem), in order. */
  plugins: readonly PcHotlistItem[]
  /** Results of the -Items entries, in the order of `plugins` that have a script; null = still loading. */
  dynamic: readonly (HotlistItemsResult | null)[]
  /** Common folders (null = not yet known); with `providers`, the provider jump points after them. */
  folders: readonly HotlistFolder[] | null
  /** config.hotlistFolders: show the common folders and the provider jump points. */
  common: boolean
}

/** The rows of the hotlist: the user's folders, then the plugins' entries, then the common folders by group. */
export function hotlistRows(p: HotlistParts): HotlistRow[] {
  const rows: HotlistRow[] = p.user.map((path) => ({ kind: 'path', label: path, path, icon: { path: TOOLBAR_ICONS.star } }))

  // Plain entries in one section; each -Items entry under its own title.
  const plain = p.plugins.filter((h) => !h.script && h.path)
  if (plain.length > 0) {
    rows.push({ kind: 'heading', label: 'Shortcuts' })
    for (const h of plain) rows.push({ kind: 'path', label: h.title, path: h.path!, detail: h.path, icon: hotlistIcon(h.icon) })
  }
  let n = 0
  for (const h of p.plugins) {
    if (!h.script) continue
    const result = p.dynamic[n++]
    rows.push({ kind: 'heading', label: h.title })
    if (result === null || result === undefined) rows.push({ kind: 'note', label: 'Loading…' })
    else if (result.items.length === 0) rows.push({ kind: 'note', label: result.error ? `Error: ${result.error}` : 'Nothing here' })
    else
      for (const i of result.items)
        rows.push({
          kind: 'path',
          label: i.name || i.path,
          path: i.path,
          detail: i.name ? i.path : undefined,
          icon: hotlistIcon(i.icon ?? h.icon),
        })
  }

  if (p.common) {
    const folders = [...(p.folders ?? []), ...PROVIDER_FOLDERS]
    let group = ''
    for (const f of folders) {
      if (f.group !== group) {
        group = f.group
        rows.push({ kind: 'heading', label: group })
      }
      rows.push({ kind: 'path', label: f.name, path: f.path, detail: f.name === f.path ? undefined : f.path, icon: hotlistIcon(f.icon) })
    }
  }
  return rows
}

// ---------------------------------------------------------------- type to filter

/** A menu row as the filter sees it. */
export interface FilterRow {
  label: string
  detail?: string
  heading?: boolean
  note?: boolean
}

const WORD_START = /[\s\\/:._\-()]/

/**
 * How well one term matches (lower is better), or -1: 0 the label starts with it, 1 a word of the label
 * does, 2 the label has it, 3 the detail (a path) has it, 4 its letters appear in order in the label from
 * a word's start (`dl` → Downloads).
 */
export function termRank(term: string, label: string, detail = ''): number {
  const l = label.toLowerCase()
  if (l.startsWith(term)) return 0
  for (let i = l.indexOf(term); i >= 0; i = l.indexOf(term, i + 1)) if (i === 0 || WORD_START.test(l[i - 1])) return 1
  if (l.includes(term)) return 2
  if (detail.toLowerCase().includes(term)) return 3
  for (let s = 0; s < l.length; s++) {
    if (s > 0 && !WORD_START.test(l[s - 1])) continue
    if (l[s] !== term[0]) continue
    let k = 1
    for (let i = s + 1; i < l.length && k < term.length; i++) if (l[i] === term[k]) k++
    if (k === term.length) return 4
  }
  return -1
}

/**
 * The rows matching `text` (whitespace-separated terms, all must match), best first, stable within a rank.
 * Headings and notes drop out while filtering; with no text the rows stay as they are.
 */
export function filterRows<T extends FilterRow>(rows: readonly T[], text: string): T[] {
  const terms = text.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [...rows]
  const scored: { row: T; score: number; at: number }[] = []
  rows.forEach((row, at) => {
    if (row.heading || row.note) return
    let score = 0
    for (const t of terms) {
      const r = termRank(t, row.label, row.detail)
      if (r < 0) return
      score += r
    }
    scored.push({ row, score, at })
  })
  return scored.sort((a, b) => a.score - b.score || a.at - b.at).map((s) => s.row)
}
