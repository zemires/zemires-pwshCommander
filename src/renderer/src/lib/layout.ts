// Font-dependent sizes of the file list. One place, so virtualization and CSS always agree.

export interface ListMetrics {
  fontSize: number
  /** Row height in CSS px (the virtual list relies on it being exact). */
  row: number
  icon: number
  /** grid-template-columns for header and rows: name, ext, size, date, attr. */
  columns: string
}

export function listMetrics(fontSize: number, showIcons: boolean): ListMetrics {
  const row = Math.max(18, Math.round(fontSize * 1.65))
  const icon = Math.min(row - 4, Math.round(fontSize * 1.25))
  const px = (em: number): string => `${Math.round(em * fontSize)}px`
  const name = showIcons ? `${icon}px minmax(0, 1fr)` : 'minmax(0, 1fr)'
  return { fontSize, row, icon, columns: `${name} ${px(4.3)} ${px(5.6)} ${px(10.2)} ${px(2.8)}` }
}

/** Quote a font family for CSS unless it already is quoted. */
export function fontStack(family: string, fallback: string): string {
  const f = family.trim()
  if (!f) return fallback
  return `${/^["']/.test(f) ? f : `"${f.replace(/"/g, '')}"`}, ${fallback}`
}
