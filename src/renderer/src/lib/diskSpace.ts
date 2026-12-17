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

/** Its tooltip: free, used and total in bytes, grouped like the status bar, each with its short size. */
export function spaceTitle(s: DiskSpace | null | undefined): string {
  if (!s || !(s.total > 0)) return ''
  const rows: [string, number][] = [
    ['Free:', s.free],
    ['Used:', s.used],
    ['Total:', s.total],
  ]
  return rows.map(([label, n]) => `${label.padEnd(7)}${formatBytes(n)} bytes (${shortSize(n)})`).join('\n')
}
