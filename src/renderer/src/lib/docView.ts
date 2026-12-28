// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Text files the F3 viewer can also show rendered (#169): Markdown as a document, CSV/TSV as a table. Pure.

export type DocKind = 'markdown' | 'csv' | 'tsv'

/** Files larger than this stay plain text (rendering runs on the UI thread). */
export const RENDER_MAX = 1024 * 1024

/** The rendered view a file name has, or null. */
export function docKind(name: string): DocKind | null {
  const leaf = name.split(/[\\/]/).pop() ?? ''
  const ext = leaf.includes('.') ? leaf.slice(leaf.lastIndexOf('.') + 1).toLowerCase() : ''
  if (ext === 'md' || ext === 'markdown' || ext === 'mdc') return 'markdown'
  if (ext === 'csv') return 'csv'
  if (ext === 'tsv' || ext === 'tab') return 'tsv'
  return null
}

/** The delimiters a CSV file may use, in order of preference when they score the same. */
export const DELIMITERS = [',', ';', '\t', '|'] as const
export type Delimiter = (typeof DELIMITERS)[number]

/**
 * Rows of `text` split at `delimiter`, RFC 4180: fields in double quotes may hold the delimiter, line ends and
 * doubled quotes (""). CRLF, LF and CR end a row; a BOM and a last empty line are dropped. At most `maxRows` rows.
 */
export function parseCsv(text: string, delimiter: string, maxRows = Infinity): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const n = text.length
  const endRow = (): void => {
    row.push(field)
    rows.push(row)
    row = []
    field = ''
  }
  while (i < n && rows.length < maxRows) {
    const c = text[i]
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        quoted = false
      } else field += c
      i++
      continue
    }
    if (c === '"' && field === '') quoted = true
    else if (c === delimiter) {
      row.push(field)
      field = ''
    } else if (c === '\r' || c === '\n') {
      endRow()
      if (c === '\r' && text[i + 1] === '\n') i++
    } else field += c
    i++
  }
  // The last row, unless the text ended with a line end.
  if ((field !== '' || row.length > 0) && rows.length < maxRows) endRow()
  return rows
}

/**
 * The delimiter of a CSV text: the one that splits its first lines into the same number of fields (more than
 * one) most often. `preferred` (tab for .tsv) wins a tie; with no evidence it is the answer.
 */
export function sniffDelimiter(text: string, preferred: Delimiter = ','): Delimiter {
  const sample = text.slice(0, 64 * 1024)
  let best: Delimiter = preferred
  let bestScore = 0
  for (const d of [preferred, ...DELIMITERS.filter((x) => x !== preferred)]) {
    const rows = parseCsv(sample, d, 20)
    // The last row may be cut off by the sample: left out unless it is the only one.
    const lines = rows.length > 1 ? rows.slice(0, -1) : rows
    const counts = new Map<number, number>()
    for (const r of lines) counts.set(r.length, (counts.get(r.length) ?? 0) + 1)
    let mode = 0
    let freq = 0
    for (const [fields, times] of counts) if (fields > 1 && (times > freq || (times === freq && fields > mode))) [mode, freq] = [fields, times]
    // Consistent lines first, then more fields.
    const score = freq * 1000 + mode
    if (freq > 0 && score > bestScore) [best, bestScore] = [d, score]
  }
  return best
}

/** Column widths in characters for a table, from its first rows: between `min` and `max`. */
export function columnWidths(rows: readonly string[][], min = 3, max = 40, sample = 500): number[] {
  const widths: number[] = []
  for (const r of rows.slice(0, sample)) {
    r.forEach((cell, i) => {
      const w = Math.min(max, Math.max(min, cell.length))
      if (w > (widths[i] ?? 0)) widths[i] = w
    })
  }
  return widths.map((w) => w ?? min)
}
