// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Font-dependent sizes of the file list. One place, so virtualization and CSS always agree.

export interface ListMetrics {
  fontSize: number
  /** Row height in CSS px (the virtual list relies on it being exact). */
  row: number
  icon: number
  /** grid-template-columns for header and rows: name, ext, size, date, attr. */
  columns: string
}

/**
 * extra: plugin columns (Register-PcColumn), widths in characters, as tracks after Ext; a column is never
 * narrower than its name, so the header always shows whole. dateChars: the widest Date text of the regional
 * format (`dateWidth()`), so the column fits it. listWidth: the list's width in px, when known. hide: the built-in
 * columns left out (`emptyColumns`: e Ext, s Size, t Date, a Attr).
 *
 * The Name keeps a minimum next to plugin columns (12em, at most 40% of the list): where they do not fit, they give
 * way first, all by the same share of their width (their cells end in …), so a wide column stays the widest.
 */
export function listMetrics(
  fontSize: number,
  showIcons: boolean,
  extra: readonly { width: number; name?: string }[] = [],
  dateChars = 16,
  listWidth?: number,
  hide = '',
): ListMetrics {
  const row = Math.max(18, Math.round(fontSize * 1.65))
  const icon = Math.min(row - 4, Math.round(fontSize * 1.25))
  const px = (em: number): string => `${Math.round(em * fontSize)}px`
  // Digits are tabular (about 0.55em in the UI font); separators and spaces are narrower.
  const date = Math.max(6, dateChars * 0.58)
  const nameMin = Math.round(12 * fontSize)
  const nameTrack = extra.length ? `minmax(min(${nameMin}px, 40%), 1fr)` : 'minmax(0, 1fr)'
  const name = showIcons ? `${icon}px ${nameTrack}` : nameTrack
  // The built-in columns after the name, in em, without the hidden ones.
  const ext = hide.includes('e') ? 0 : 4.3
  const after = [hide.includes('s') ? 0 : 5.2, hide.includes('t') ? 0 : date, hide.includes('a') ? 0 : 2.6].filter((w) => w > 0)
  // Characters by code point (an emoji header is one), the list font's 0.6em each.
  const chars = (c: { width: number; name?: string }): number => Math.max(c.width, [...(c.name ?? '')].length)
  const widths = extra.map((c) => (chars(c) + 1) * fontSize * 0.6)
  let share = 1
  if (listWidth && widths.length) {
    // Everything else on the row: the fixed tracks, the gaps (0.5rem) and the padding (0.75rem each side, and the
    // header's 10px gutter).
    const tracks = (showIcons ? 1 : 0) + 1 + (ext ? 1 : 0) + after.length + widths.length
    const fixed = (showIcons ? icon : 0) + (ext + after.reduce((a, b) => a + b, 0)) * fontSize + (tracks - 1) * 8 + 34
    const room = listWidth - fixed - Math.min(nameMin, listWidth * 0.4)
    const want = widths.reduce((a, b) => a + b, 0)
    if (room < want) share = Math.max(0, room) / want
  }
  // minmax(0, …): should the estimate be off, the grid still shrinks them before the name.
  const plugin = widths.map((w) => ` minmax(0, ${Math.round(w * share)}px)`).join('')
  const tail = after.map((w) => ` ${px(w)}`).join('')
  return { fontSize, row, icon, columns: `${name}${ext ? ` ${px(ext)}` : ''}${plugin}${tail}` }
}

/**
 * The built-in columns to leave out (letters as in `hide`) so that the Name keeps its minimum in a narrow panel:
 * Attr goes first, then Date, then Size. Ext stays, as it belongs to the name. plugins: how many plugin columns
 * show (they shrink to nothing first, listMetrics, but keep their gaps). listWidth 0: not known yet.
 */
export function narrowColumns(hide: string, fontSize: number, showIcons: boolean, dateChars: number, listWidth: number, plugins = 0): string {
  if (!listWidth) return hide
  const icon = listMetrics(fontSize, showIcons).icon
  const nameMin = Math.min(12 * fontSize, listWidth * 0.4)
  const em: Record<string, number> = { e: 4.3, s: 5.2, t: Math.max(6, dateChars * 0.58), a: 2.6 }
  let out = hide
  for (const c of 'ats') {
    const shown = [...'esta'].filter((k) => !out.includes(k))
    const tracks = (showIcons ? 1 : 0) + 1 + shown.length + plugins
    const fixed = (showIcons ? icon : 0) + shown.reduce((sum, k) => sum + em[k], 0) * fontSize + (tracks - 1) * 8 + 34
    if (listWidth - fixed >= nameMin) break
    if (!out.includes(c)) out += c
  }
  return out
}

/** grid-template-columns of the disk usage view (#33): name, bar, percent, size on disk, files. */
export function usageColumns(fontSize: number, icon: number | null): string {
  const px = (em: number): string => `${Math.round(em * fontSize)}px`
  return `${icon !== null ? `${icon}px ` : ''}minmax(0, 1fr) minmax(${px(3)}, ${px(10)}) ${px(3.8)} ${px(5.2)} ${px(5.4)}`
}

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
      : `minmax(${Math.round(8 * ch)}px, 1fr)`,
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
