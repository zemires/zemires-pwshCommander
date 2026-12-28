// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The column layouts in config.json (#198), in the order the columns show: the panels' (`columns`), one per provider,
// and the format view's and list popup's (`formatColumns`), one per provider and type.

/** 'name' | 'ext' | 'size' | 'time' | 'attr' | 'plugin:<Name>' (Register-PcColumn); in formatColumns 'fmt:<label>'. */
export type ColumnId = string

export interface ColumnEntry {
  id: ColumnId
  /** In characters of the list font, as a plugin column's -Width; none: the column's own default. */
  width?: number
  hidden?: boolean
}

export type ColumnLayout = ColumnEntry[]
/** By provider (lib/columns.ts `layoutKey`), or by provider and type (lib/formatLayout.ts `formatKey`). */
export type ColumnLayouts = Record<string, ColumnLayout>

/** width: characters; columns: per layout; layouts: in all; text: the length of a key or an id. */
export const COLUMN_LIMITS = { width: [2, 120], columns: 64, layouts: 100, text: 200 } as const

const BUILTIN: readonly string[] = ['name', 'ext', 'size', 'time', 'attr']
// eslint-disable-next-line no-control-regex
const isText = (s: string): boolean => s.length > 0 && s.length <= COLUMN_LIMITS.text && !/[\u0000-\u001f]/.test(s)
const isId = (v: unknown): v is string => typeof v === 'string' && (BUILTIN.includes(v) || (/^(plugin|fmt):./.test(v) && isText(v)))

function parseLayout(v: readonly unknown[]): ColumnLayout {
  const out: ColumnLayout = []
  for (const x of v) {
    if (out.length === COLUMN_LIMITS.columns) break
    if (typeof x !== 'object' || x === null) continue
    const { id, width, hidden } = x as Record<string, unknown>
    if (!isId(id) || out.some((c) => c.id === id)) continue
    const c: ColumnEntry = { id }
    // Name takes the rest of the width and always shows.
    if (id !== 'name') {
      const [lo, hi] = COLUMN_LIMITS.width
      if (typeof width === 'number' && Number.isFinite(width)) c.width = Math.min(hi, Math.max(lo, width))
      if (hidden === true) c.hidden = true
    }
    out.push(c)
  }
  return out
}

/** The layouts a config.json holds: invalid parts are dropped, widths clamped, the first of an id wins (guard.rs does the same). */
export function parseColumnLayouts(v: unknown): ColumnLayouts {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return {}
  const valid = Object.entries(v).filter((e): e is [string, unknown[]] => isText(e[0]) && Array.isArray(e[1]))
  return Object.fromEntries(valid.slice(0, COLUMN_LIMITS.layouts).map(([k, l]) => [k, parseLayout(l)]))
}
