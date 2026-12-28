// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Text files the F3 viewer can also show rendered (#169): Markdown as a document (its YAML front matter
// as a table, #191), CSV/TSV as a table. Pure.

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

/** The front matter of a Markdown file: its properties, or null when they could not be read (`source` then shows). */
export interface FrontMatter {
  rows: [key: string, value: string][] | null
  source: string
}

/** Splits a leading `---` … `---` block (at the very start of the file) off a Markdown text. */
export function splitFrontMatter(text: string): { front: FrontMatter | null; body: string } {
  const m = /^\ufeff?---[ \t]*(?:\r\n?|\n)(?:([\s\S]*?)(?:\r\n?|\n))??(?:---|\.\.\.)[ \t]*(?:\r\n?|\n|$)/.exec(text)
  if (!m) return { front: null, body: text }
  const source = m[1] ?? ''
  return { front: { rows: parseFrontMatter(source), source }, body: text.slice(m[0].length) }
}

/** `key: value`, `"key": value`; the colon ends the line or a space follows it. */
const YAML_KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#[\]{},&*!|>%@`?-][^#]*?|[-?][^\s#][^#]*?)\s*:(?:\s+(.*))?$/
const YAML_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '"': '"', '\\': '\\', '/': '/' }

/** A value without the comment after it (` # …` outside quotes). */
function stripComment(s: string): string {
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === '\\' && quote === '"') i++
      else if (c === quote) quote = ''
    } else if ((c === '"' || c === "'") && (i === 0 || /[\s,[]/.test(s[i - 1]))) quote = c
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trim()
  }
  return s.trim()
}

/** A scalar's text; null for what this parser does not read (flow maps, anchors, tags, an open quote). */
function yamlScalar(s: string): string | null {
  if (/^"(?:[^"\\]|\\.)*"$/.test(s)) return s.slice(1, -1).replace(/\\(.)/g, (_, c: string) => YAML_ESCAPES[c] ?? `\\${c}`)
  if (/^'(?:[^']|'')*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'")
  return /^["'[\]{}&*!|>%@`]/.test(s) || /:(?:\s|$)/.test(s) ? null : s
}

/** A value on one line: a scalar, or `[a, b]` joined with `, `. */
function yamlValue(s: string): string | null {
  if (!s.startsWith('[')) return yamlScalar(s)
  if (!s.endsWith(']')) return null
  const inner = s.slice(1, -1).trim().replace(/,$/, '')
  if (!inner) return ''
  const items = (inner.match(/(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,])+/g) ?? []).map((x) => yamlScalar(x.trim()))
  return items.includes(null) ? null : items.join(', ')
}

/**
 * The properties of a front matter block, in order: scalars, `[a, b]` and `- a` lists (joined with `, `), nested maps
 * as `key.sub`, `|` and `>` blocks, quotes and `#` comments. Null when it holds anything else.
 */
export function parseFrontMatter(source: string): [key: string, value: string][] | null {
  const lines = source.split(/\r\n?|\n/)
  const rows: [string, string][] = []
  const indentOf = (l: string): number => l.length - l.trimStart().length
  const blank = (l: string): boolean => /^\s*(?:#.*)?$/.test(l)
  let i = 0
  /** The next line that says something, or null. */
  const peek = (): string | null => {
    while (i < lines.length && blank(lines[i])) i++
    return i < lines.length ? lines[i] : null
  }
  /** The items of a list at `indent`; null when one is not a scalar. */
  const list = (indent: number): string | null => {
    const items: string[] = []
    for (let l = peek(); l !== null && indentOf(l) === indent && /^-(?:\s|$)/.test(l.trimStart()); l = peek()) {
      const item = yamlValue(stripComment(l.trimStart().slice(1)))
      if (item === null) return null
      items.push(item)
      i++
    }
    return items.join(', ')
  }
  /** A `|` or `>` block: the lines indented deeper than its key. */
  const block = (indent: number, folded: boolean): string => {
    const taken: string[] = []
    while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > indent)) taken.push(lines[i++])
    const cut = Math.min(...taken.filter((l) => l.trim()).map(indentOf))
    const text = taken.map((l) => l.slice(cut).trimEnd()).join('\n').trimEnd()
    return folded ? text.replace(/([^\n])\n(?=[^\n])/g, '$1 ').replace(/\n\n/g, '\n') : text
  }
  const map = (indent: number, prefix: string): boolean => {
    for (let l = peek(); l !== null && indentOf(l) >= indent; l = peek()) {
      const m = indentOf(l) === indent && !l.slice(0, indent).includes('\t') ? YAML_KEY.exec(l.trim()) : null
      const name = m && yamlScalar(m[1])
      if (!m || name === null) return false
      const key = prefix + name
      const value = stripComment(m[2] ?? '')
      i++
      let text: string | null
      if (/^[|>][+-]?\d?[+-]?$/.test(value)) text = block(indent, value[0] === '>')
      else if (value) text = yamlValue(value)
      else {
        const next = peek()
        const at = next === null ? -1 : indentOf(next)
        if (next !== null && at >= indent && /^-(?:\s|$)/.test(next.trimStart())) text = list(at)
        else if (at > indent) {
          if (!map(at, `${key}.`)) return false
          continue
        } else text = ''
      }
      if (text === null) return false
      rows.push([key, text])
    }
    return true
  }
  // A line left over is indented less than the first one.
  return map(0, '') && peek() === null ? rows : null
}
