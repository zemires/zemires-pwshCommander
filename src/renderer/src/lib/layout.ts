// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Font-dependent sizes of the file list. One place, so virtualization and CSS always agree.

import { COLUMN_LIMITS } from '@shared/columns'
import type { PluginColumn } from '@shared/protocol'
import { panelColumns, type PanelColumn } from './columns'

export interface ListMetrics {
  fontSize: number
  /** Row height in CSS px (the virtual list relies on it being exact). */
  row: number
  icon: number
  /** grid-template-columns for header and rows: name, ext, size, date, attr. */
  columns: string
}

/** Widths in em of the built-in columns after Name; Date fits the regional format's widest text (`dateWidth()`). */
function builtinEm(id: string, dateChars: number): number {
  if (id === 'ext') return 4.3
  if (id === 'size') return 5.2
  // Digits are tabular (about 0.55em in the UI font); separators and spaces are narrower.
  if (id === 'time') return Math.max(6, dateChars * 0.58)
  return 2.6
}

/** A width in characters as px: the list font's 0.6em each, and one for the space between columns. */
const charsPx = (chars: number, fontSize: number): number => (chars + 1) * fontSize * 0.6

/** A column's full width in px: the user's, else a plugin column's (at least its name, so the header shows whole). */
function columnPx(c: PanelColumn, fontSize: number, dateChars: number): number {
  if (c.width !== undefined) return charsPx(c.width, fontSize)
  // Characters by code point (an emoji header is one).
  if (c.def) return charsPx(Math.max(c.def.width, [...(c.def.name ?? '')].length), fontSize)
  return builtinEm(c.id, dateChars) * fontSize
}

/** A column's own width in whole characters, without the user's. */
export function defaultWidth(c: PanelColumn, dateChars: number): number {
  return Math.round(columnPx({ ...c, width: undefined }, 10, dateChars) / 6 - 1)
}

/** Columns that shrink to leave the Name its minimum: the plugins', and an Ext the user made wider. */
const givesWay = (c: PanelColumn): boolean => c.plugin >= 0 || (c.id === 'ext' && c.width !== undefined)

const rowHeight = (fontSize: number): number => Math.max(18, Math.round(fontSize * 1.65))
const iconSize = (fontSize: number): number => Math.min(rowHeight(fontSize) - 4, Math.round(fontSize * 1.25))

/** What a row needs besides the Name and the columns that give way, in px. */
function fixedPx(cols: readonly PanelColumn[], fontSize: number, showIcons: boolean, dateChars: number): number {
  const tracks = cols.length + (showIcons ? 1 : 0)
  const fixed = cols.filter((c) => c.id !== 'name' && !givesWay(c)).reduce((sum, c) => sum + columnPx(c, fontSize, dateChars), 0)
  // The gaps (0.5rem) and the padding (0.75rem each side, and the header's 10px gutter).
  return (showIcons ? iconSize(fontSize) : 0) + fixed + (tracks - 1) * 8 + 34
}

/**
 * grid-template-columns for header and rows of the normal view, in the columns' order (lib/columns.ts).
 * listWidth: the list's width in px, when known.
 *
 * The Name keeps a minimum next to plugin columns (12em, at most 40% of the list): where they do not fit, they give
 * way first, all by the same share of their width (their cells end in …), so a wide column stays the widest.
 */
export function columnTracks(cols: readonly PanelColumn[], fontSize: number, showIcons: boolean, dateChars = 16, listWidth?: number): string {
  const nameMin = Math.round(12 * fontSize)
  const flexible = cols.filter(givesWay)
  const want = flexible.reduce((sum, c) => sum + columnPx(c, fontSize, dateChars), 0)
  let share = 1
  if (listWidth && want > 0) {
    const room = listWidth - fixedPx(cols, fontSize, showIcons, dateChars) - Math.min(nameMin, listWidth * 0.4)
    if (room < want) share = Math.max(0, room) / want
  }
  const tracks = cols.map((c) => {
    if (c.id === 'name') return flexible.length ? `minmax(min(${nameMin}px, 40%), 1fr)` : 'minmax(0, 1fr)'
    const px = columnPx(c, fontSize, dateChars)
    // minmax(0, …): should the estimate be off, the grid still shrinks them before the name.
    return givesWay(c) ? `minmax(0, ${Math.round(px * share)}px)` : `${Math.round(px)}px`
  })
  return (showIcons ? `${iconSize(fontSize)}px ` : '') + tracks.join(' ')
}

/**
 * The list's sizes, with the tracks of the default columns: extra: plugin columns (Register-PcColumn), after Ext;
 * hide: the built-in columns left out (`emptyColumns`: e Ext, s Size, t Date, a Attr).
 */
export function listMetrics(
  fontSize: number,
  showIcons: boolean,
  extra: readonly { width: number; name?: string }[] = [],
  dateChars = 16,
  listWidth?: number,
  hide = '',
): ListMetrics {
  const cols = panelColumns(undefined, [], hide)
  // Put in here, not by panelColumns, which tells them apart by name: these may have none.
  const plugins = extra.map((c, plugin): PanelColumn => ({ id: `plugin:${plugin}`, plugin, def: c as PluginColumn }))
  cols.splice(cols.some((c) => c.id === 'ext') ? 2 : 1, 0, ...plugins)
  return { fontSize, row: rowHeight(fontSize), icon: iconSize(fontSize), columns: columnTracks(cols, fontSize, showIcons, dateChars, listWidth) }
}

/**
 * The built-in columns to leave out as well (letters as `emptyColumns` gives them) so that the Name keeps its minimum
 * in a narrow panel: Attr goes first, then Date, then Size. Ext stays, as it belongs to the name. Plugin columns
 * shrink to nothing first (columnTracks), but keep their gaps. listWidth 0: not known yet.
 */
export function narrowColumns(cols: readonly PanelColumn[], fontSize: number, showIcons: boolean, dateChars: number, listWidth: number): string {
  if (!listWidth) return ''
  const nameMin = Math.min(12 * fontSize, listWidth * 0.4)
  let left = cols
  let out = ''
  for (const [id, letter] of [['attr', 'a'], ['time', 't'], ['size', 's']]) {
    if (listWidth - fixedPx(left, fontSize, showIcons, dateChars) >= nameMin) break
    if (!left.some((c) => c.id === id)) continue
    left = left.filter((c) => c.id !== id)
    out += letter
  }
  return out
}

/** The most px a column can have while the others keep their full widths and the Name its minimum. */
export function columnRoom(cols: readonly PanelColumn[], id: string, fontSize: number, showIcons: boolean, dateChars: number, listWidth: number): number {
  const flexible = cols.filter(givesWay).reduce((sum, c) => sum + columnPx(c, fontSize, dateChars), 0)
  const own = cols.filter((c) => c.id === id).reduce((sum, c) => sum + columnPx(c, fontSize, dateChars), 0)
  return Math.floor(listWidth - fixedPx(cols, fontSize, showIcons, dateChars) - flexible + own - Math.min(12 * fontSize, listWidth * 0.4))
}

/**
 * The width in characters to store for a column dragged to px. Columns that give way show less than their width in
 * a narrow list (columnTracks): the full width is worked back from the one shown, so the edge follows the pointer
 * and the column has its room again in a wider panel.
 */
export function draggedWidth(cols: readonly PanelColumn[], id: string, px: number, fontSize: number, showIcons: boolean, dateChars: number, listWidth: number): number {
  // With a width of its own an Ext gives way too.
  const next = cols.map((c) => (c.id === id ? { ...c, width: 0 } : c))
  let full = px
  if (listWidth && next.some((c) => c.id === id && givesWay(c))) {
    const others = next.filter((c) => c.id !== id && givesWay(c)).reduce((sum, c) => sum + columnPx(c, fontSize, dateChars), 0)
    const room = listWidth - fixedPx(next, fontSize, showIcons, dateChars) - Math.min(12 * fontSize, listWidth * 0.4)
    // Shown is full * room / (full + others).
    if (px + others > room && px < room) full = (px * others) / (room - px)
  }
  return widthInChars(full, fontSize, full)
}

/** A column's width in characters, as it is stored, for px on the screen, at most maxPx. */
export function widthInChars(px: number, fontSize: number, maxPx: number): number {
  const [lo, hi] = COLUMN_LIMITS.width
  // Two decimals: finer than a pixel. Down, so that maxPx is kept.
  const chars = Math.floor((Math.min(px, maxPx) / (fontSize * 0.6) - 1) * 100 + 1e-6) / 100
  return Math.min(hi, Math.max(lo, chars))
}

/** grid-template-columns of the disk usage view (#33): name, bar, percent, size on disk, files. */
export function usageColumns(fontSize: number, icon: number | null): string {
  const px = (em: number): string => `${Math.round(em * fontSize)}px`
  return `${icon !== null ? `${icon}px ` : ''}minmax(0, 1fr) minmax(${px(3)}, ${px(10)}) ${px(3.8)} ${px(5.2)} ${px(5.4)}`
}

/** The least a format view's column that takes the rest keeps, in em (8 characters). */
export const FORMAT_MIN = 4.8

/**
 * grid-template-columns for the PowerShell format view. Widths are in characters, as in the format data:
 * those columns shrink when the panel is narrow; width 0 takes the remaining space, and with none the
 * last column does (as Format-Table does).
 */
export function formatColumns(cols: readonly { width: number }[], fontSize: number, icon: number | null): string {
  const ch = fontSize * 0.6
  const flexLast = !cols.some((c) => c.width <= 0)
  const tracks = cols.map((c, i) =>
    c.width > 0 && !(flexLast && i === cols.length - 1)
      ? `minmax(0, ${Math.round((c.width + 1) * ch)}px)`
      : `minmax(${Math.round(FORMAT_MIN * fontSize)}px, 1fr)`,
  )
  return (icon !== null ? `${icon}px ` : '') + tracks.join(' ')
}

/** Width of the splitter between the panels, in px. */
export const PANEL_SPLITTER = 5

/**
 * The left panel's share that puts the panel splitter under the pointer. grab: where in the splitter it was
 * grabbed; left, width: the panels' box. Not clamped (store.setPanelSplit does that).
 */
export function panelShare(x: number, grab: number, left: number, width: number): number {
  const room = width - PANEL_SPLITTER
  return room > 0 ? (x - grab - left) / room : 0.5
}

/** Quote a font family for CSS unless it already is quoted. */
export function fontStack(family: string, fallback: string): string {
  const f = family.trim()
  if (!f) return fallback
  return `${/^["']/.test(f) ? f : `"${f.replace(/"/g, '')}"`}, ${fallback}`
}
