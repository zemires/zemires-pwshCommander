// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { DiskSpace } from '@shared/protocol'
import { formatBytes } from './entries'

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']

/** A size as Explorer writes it, in units of 1024: "512 B", "9.5 GB", "476 GB". */
export function shortSize(bytes: number): string {
  let v = Math.max(0, bytes)
  let u = 0
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024
    u++
  }
  if (u === 0) return `${v} B`
  // 9.95 rounds to "10.0": use the whole number from there.
  const one = v.toFixed(1)
  return `${Number(one) < 10 ? one : Math.round(v)} ${UNITS[u]}`
}

/** The panel header's text: "120 GB free of 476 GB" (no space known: ''). */
export function spaceText(s: DiskSpace | null | undefined): string {
  if (!s || !(s.total > 0)) return ''
  return `${shortSize(s.free)} free of ${shortSize(s.total)}`
}

/** A share of the total as a percentage: whole numbers, one decimal near either end ("4.6%", "99.5%"),
 *  so a nearly full drive does not read as 100% or 0% free. */
export function percentText(n: number, total: number): string {
  if (!(total > 0)) return ''
  const p = Math.min(100, Math.max(0, (n / total) * 100))
  return `${p < 10 || p > 90 ? Number(p.toFixed(1)) : Math.round(p)}%`
}

/** Its tooltip: free, used and total in bytes, grouped like the status bar, each with its short size;
 *  free and used with their share of the total. */
export function spaceTitle(s: DiskSpace | null | undefined): string {
  if (!s || !(s.total > 0)) return ''
  const rows: [string, number, boolean][] = [
    ['Free:', s.free, true],
    ['Used:', s.used, true],
    ['Total:', s.total, false],
  ]
  return rows
    .map(
      ([label, n, share]) =>
        `${label.padEnd(7)}${formatBytes(n)} bytes (${shortSize(n)}${share ? `, ${percentText(n, s.total)}` : ''})`,
    )
    .join('\n')
}

/** Share of the drive in use, 0–1, for the bar under the header text. */
export function usedShare(s: DiskSpace): number {
  return s.total > 0 ? Math.min(1, Math.max(0, s.used / s.total)) : 0
}

/** How the bar's used part is coloured: `crit` (red) over 90% used, `warn` (yellow) over 70%, else `ok` (cyan). */
export type SpaceLevel = 'ok' | 'warn' | 'crit'
export function spaceLevel(s: DiskSpace): SpaceLevel {
  if (!(s.total > 0)) return 'ok'
  const used = usedShare(s)
  return used > 0.9 ? 'crit' : used > 0.7 ? 'warn' : 'ok'
}
