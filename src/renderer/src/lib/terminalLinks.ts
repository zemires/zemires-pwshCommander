// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/** Web links in the terminal's text (`Terminal.tsx` registers them as xterm links; Ctrl+click opens them). */

export interface UrlMatch {
  /** Index of the first character in the text. */
  start: number
  /** Index after the last character. */
  end: number
  url: string
}

// Up to whitespace, quotes, angle brackets and backticks (PowerShell's escape, and Markdown's code spans).
const URL_RE = /\bhttps?:\/\/[^\s"'<>`]+/gi
const PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

const count = (s: string, c: string): number => s.split(c).length - 1

/** Drops trailing punctuation that ends a sentence, and closing brackets the URL did not open. */
function trimUrl(u: string): string {
  for (;;) {
    const last = u.at(-1) ?? ''
    if ('.,;:!?'.includes(last) && last !== '') u = u.slice(0, -1)
    else if (PAIRS[last] && count(u, last) > count(u, PAIRS[last])) u = u.slice(0, -1)
    else return u
  }
}

/** The http(s) URLs in a line of text, with a host. */
export function findUrls(text: string): UrlMatch[] {
  const out: UrlMatch[] = []
  for (const m of text.matchAll(URL_RE)) {
    const url = trimUrl(m[0])
    if (/^https?:\/\/[^/?#]/i.test(url)) out.push({ start: m.index, end: m.index + url.length, url })
  }
  return out
}

/**
 * The cells of `[start, end)` in a logical line that begins on buffer row `firstRow` (0-based) and wraps every
 * `cols` cells, as xterm's 1-based, inclusive link range.
 */
export function cellRange(start: number, end: number, firstRow: number, cols: number) {
  const at = (i: number) => ({ x: (i % cols) + 1, y: firstRow + Math.floor(i / cols) + 1 })
  return { start: at(start), end: at(end - 1) }
}
