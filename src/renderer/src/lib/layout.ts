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
 * format (`dateWidth()`), so the column fits it.
 */
export function listMetrics(
  fontSize: number,
  showIcons: boolean,
  extra: readonly { width: number; name?: string }[] = [],
  dateChars = 16,
): ListMetrics {
  const row = Math.max(18, Math.round(fontSize * 1.65))
  const icon = Math.min(row - 4, Math.round(fontSize * 1.25))
  const px = (em: number): string => `${Math.round(em * fontSize)}px`
  const name = showIcons ? `${icon}px minmax(0, 1fr)` : 'minmax(0, 1fr)'
  // Characters by code point (an emoji header is one), the list font's 0.6em each.
  const chars = (c: { width: number; name?: string }): number => Math.max(c.width, [...(c.name ?? '')].length)
  const plugin = extra.map((c) => ` ${Math.round((chars(c) + 1) * fontSize * 0.6)}px`).join('')
  // Digits are tabular (about 0.55em in the UI font); separators and spaces are narrower.
  const date = Math.max(6, dateChars * 0.58)
  return { fontSize, row, icon, columns: `${name} ${px(4.3)}${plugin} ${px(5.2)} ${px(date)} ${px(2.6)}` }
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

/** Quote a font family for CSS unless it already is quoted. */
export function fontStack(family: string, fallback: string): string {
  const f = family.trim()
  if (!f) return fallback
  return `${/^["']/.test(f) ? f : `"${f.replace(/"/g, '')}"`}, ${fallback}`
}
