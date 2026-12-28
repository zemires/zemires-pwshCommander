// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The columns of the PowerShell format view and the list popup (#198): the format data's columns merged with the
// stored layout (config.formatColumns). One column at least takes the rest of the width; it need not be the first.

import { COLUMN_LIMITS, type ColumnLayout } from '@shared/columns'
import type { FormatColumn, ListFormat } from '@shared/protocol'

export interface ShownFormatColumn extends FormatColumn {
  /** fmt:<label>; '' for the popup's Folder, which is not stored. */
  id: string
  /** Its place in the format data, and so in Entry.f; -1 for Folder. */
  index: number
}

/** The list popup's columns without format data: like the panels' normal view. */
const PLAIN: FormatColumn[] = [
  { label: 'Name', width: 0, align: 'left' },
  { label: 'Ext', width: 6, align: 'left' },
  { label: 'Size', width: 9, align: 'right' },
  { label: 'Date', width: 16, align: 'right' },
]
/** The list popup's last column when its items come from several folders. */
const FOLDER: ShownFormatColumn = { id: '', index: -1, label: 'Folder', width: 0, align: 'left' }

/** The list popup's columns before the layout, and the one with the names (-1: none is labelled so); type '': PLAIN. */
export function listColumns(format: ListFormat | null): { type: string; columns: FormatColumn[]; nameCol: number } {
  if (!format || format.columns.length === 0) return { type: '', columns: PLAIN, nameCol: 0 }
  return { type: format.type, columns: format.columns, nameCol: format.columns.findIndex((c) => /name/i.test(c.label)) }
}

/**
 * The key in config.formatColumns: the provider (as in config.columns) and the items' type. The first item decides
 * the type, so files and folders, which have the same view, count as one.
 */
export function formatKey(provider: string, type: string): string {
  const t = type === 'System.IO.FileInfo' || type === 'System.IO.DirectoryInfo' ? 'System.IO.FileSystemInfo' : type
  return `${provider}|${t}`.slice(0, COLUMN_LIMITS.text)
}

/** The dialog's title: the type without its namespace. */
export const formatTitle = (type: string): string => `Columns: ${type.split('.').pop() || 'list'} (format view)`

/** The columns' ids: their labels, repeated ones with a number. */
export function formatIds(cols: readonly FormatColumn[]): string[] {
  const out: string[] = []
  for (const { label } of cols) {
    // Room for the number; no control characters, which the config refuses.
    // eslint-disable-next-line no-control-regex
    const base = `fmt:${label.replace(/[\u0000-\u001f]/g, ' ').slice(0, COLUMN_LIMITS.text - 10) || '?'}`
    let id = base
    for (let n = 2; out.includes(id); n++) id = `${base}#${n}`
    out.push(id)
  }
  return out
}

/** The whole layout: the stored one with the columns it does not have after the one before them in the format data. */
export function wholeFormatLayout(layout: ColumnLayout | undefined, ids: readonly string[]): ColumnLayout {
  const out = [...(layout ?? [])]
  ids.forEach((id, i) => {
    if (out.some((c) => c.id === id)) return
    out.splice(i === 0 ? 0 : out.findIndex((c) => c.id === ids[i - 1]) + 1, 0, { id })
  })
  return out
}

/**
 * The columns to show, in order. Width 0 takes the rest: a column the format data gives no width and the user
 * neither; when there is none, the last such column whatever the user gave it, else the last column (as Format-Table
 * does), by the format data's order, so moving columns does not change which one it is.
 * keep: the column with the names, which always shows. folder: Folder follows and takes the rest too.
 */
export function shownFormatColumns(cols: readonly FormatColumn[], layout: ColumnLayout | undefined, keep: number, folder: boolean): ShownFormatColumn[] {
  const ids = formatIds(cols)
  const shown = wholeFormatLayout(layout, ids).flatMap((c) => {
    const index = ids.indexOf(c.id)
    return index < 0 || (c.hidden && index !== keep) ? [] : [{ index, id: c.id, own: cols[index].width, width: c.width }]
  })
  const rest = new Set(shown.filter((c) => c.own <= 0 && c.width === undefined).map((c) => c.index))
  if (rest.size === 0 && !folder) {
    const open = shown.filter((c) => c.own <= 0)
    rest.add(Math.max(...(open.length > 0 ? open : shown).map((c) => c.index)))
  }
  return shown.map(({ index, id, own, width }) => ({ ...cols[index], id, index, width: rest.has(index) ? 0 : (width ?? own) }))
}

/** With the popup's Folder column, when it has one. */
export const withFolder = (cols: ShownFormatColumn[], folder: boolean): ShownFormatColumn[] => (folder ? [...cols, FOLDER] : cols)

/**
 * The side of a header with the grip that resizes the column: the one facing a column that takes the rest, so the
 * edge follows the pointer. None for the only such column, nor for the last of several.
 */
export function formatGrip(cols: readonly ShownFormatColumn[], c: ShownFormatColumn): 'left' | 'right' | null {
  const at = cols.indexOf(c)
  if (cols.some((x, i) => i > at && x.width === 0)) return 'right'
  return c.width === 0 ? null : 'left'
}
