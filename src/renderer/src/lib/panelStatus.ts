// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The panel's status line: counts and sizes of what the panel shows and what is selected, in words.

import type { Entry } from '@shared/protocol'
import { shortSize } from './diskSpace'
import { formatBytes } from './entries'

export interface StatusCounts {
  files: number
  dirs: number
  /** Files' sizes, plus the folder sizes calculated with Space. */
  bytes: number
  selFiles: number
  selDirs: number
  selBytes: number
  /** Hidden items the panel leaves out (showHidden off). */
  hidden: number
}

/**
 * Counts `items` (the panel's listing, or what its quick filter shows; ".." is not passed), leaving out
 * hidden items when they are not shown: those are counted in `hidden` instead.
 */
export function panelCounts(
  items: readonly Entry[],
  selected: ReadonlySet<string>,
  dirSizes: ReadonlyMap<string, number | null>,
  showHidden: boolean,
): StatusCounts {
  const c: StatusCounts = { files: 0, dirs: 0, bytes: 0, selFiles: 0, selDirs: 0, selBytes: 0, hidden: 0 }
  for (const e of items) {
    if (!showHidden && e.a.includes('h')) {
      c.hidden++
      continue
    }
    const sel = selected.has(e.n)
    // Folder sizes calculated with Space count like TC: in the totals and the selection.
    const size = e.d ? (dirSizes.get(e.n) ?? 0) : e.s
    if (e.d) c.dirs++
    else c.files++
    c.bytes += size
    if (sel) {
      if (e.d) c.selDirs++
      else c.selFiles++
      c.selBytes += size
    }
  }
  return c
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** "3 folders, 12 files" ("Empty" for none); with `of`, "2 of 12 files": only the kinds selected. */
export function countText(c: StatusCounts, selection: boolean): string {
  if (selection) {
    const parts: string[] = []
    if (c.selDirs) parts.push(`${c.selDirs} of ${plural(c.dirs, 'folder')}`)
    if (c.selFiles) parts.push(`${c.selFiles} of ${plural(c.files, 'file')}`)
    return parts.join(', ') + ' selected'
  }
  const parts: string[] = []
  if (c.dirs) parts.push(plural(c.dirs, 'folder'))
  if (c.files) parts.push(plural(c.files, 'file'))
  return parts.length ? parts.join(', ') : 'Empty'
}

/** The size part: "1.2 GB of 29.5 GB" for a selection, else the total; '' when there is nothing to size. */
export function sizeText(c: StatusCounts, selection: boolean): string {
  if (selection) return `${shortSize(c.selBytes)} of ${shortSize(c.bytes)}`
  return c.files || c.bytes ? shortSize(c.bytes) : ''
}

/** The status line's tooltip: the exact byte counts. */
export function statusTitle(c: StatusCounts, selection: boolean): string {
  const total = `${formatBytes(c.bytes)} bytes in total`
  return selection ? `${formatBytes(c.selBytes)} bytes selected · ${total}` : total
}
