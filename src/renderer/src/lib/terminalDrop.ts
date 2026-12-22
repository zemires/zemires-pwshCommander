// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { q } from './ps'

/** Characters that never need quoting in a PowerShell argument (paths as Explorer gives them). */
const PLAIN = /^[A-Za-z0-9_.:\\/+~=-]+$/

/** A path as a PowerShell argument: as is when that is safe, else a single-quoted literal (`q`). */
export function quotePath(path: string): string {
  return PLAIN.test(path) && !path.startsWith('-') ? path : q(path)
}

/**
 * The text a drop of files on the terminal inserts at the cursor, as Windows Terminal does: the paths,
 * quoted where needed and joined with `, ` (an array literal, so `Remove-Item 'a', 'b'` works). A space
 * goes first unless the character before the cursor (`before`, '' at the line start) already is one.
 */
export function dropText(paths: string[], before: string): string {
  if (paths.length === 0) return ''
  const text = paths.map(quotePath).join(', ')
  return before === '' || /\s/.test(before) ? text : ` ${text}`
}
