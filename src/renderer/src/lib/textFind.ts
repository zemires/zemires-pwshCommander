// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/** Find in the F3 viewer: pure helpers, the DOM side lives in `Dialogs.tsx`. */

/** At most this many matches are highlighted; the counter shows "limit+". */
export const FIND_LIMIT = 10000

/** Start offsets of every case-insensitive, non-overlapping occurrence of `query` in `text`. */
export function findAll(text: string, query: string, limit = FIND_LIMIT): number[] {
  if (!query) return []
  const hay = text.toLowerCase()
  const needle = query.toLowerCase()
  // toLowerCase keeps the length for almost everything; when it does not, offsets would drift, so search as is.
  const same = hay.length === text.length && needle.length === query.length
  const h = same ? hay : text
  const n = same ? needle : query
  const out: number[] = []
  for (let i = h.indexOf(n); i !== -1 && out.length < limit; i = h.indexOf(n, i + n.length)) out.push(i)
  return out
}

/** The first match at or after `offset`, wrapping to the first one; -1 when there is none. */
export function matchFrom(starts: readonly number[], offset: number): number {
  if (starts.length === 0) return -1
  let lo = 0
  let hi = starts.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] < offset) lo = mid + 1
    else hi = mid
  }
  return lo < starts.length ? lo : 0
}

/** The next (`step` 1) or previous (-1) match index, wrapping around. */
export function stepMatch(count: number, current: number, step: 1 | -1): number {
  if (count === 0) return -1
  if (current < 0) return step === 1 ? 0 : count - 1
  return (current + step + count) % count
}
