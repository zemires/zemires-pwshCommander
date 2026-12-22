// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Dates in the user's Windows regional format: the bridge sends the culture's short date and time
// patterns (Get-Culture, user overrides included) in its hello; .NET custom format strings are compiled
// once into a formatter, since the file list formats every visible row.
import type { DateFormat } from '@shared/protocol'

type Part = string | ((d: Date) => string)

const pad = (n: number, w = 2): string => String(n).padStart(w, '0')

function token(ch: string, n: number, f: DateFormat): Part {
  switch (ch) {
    case 'd':
      if (n === 1) return (d) => String(d.getDate())
      if (n === 2) return (d) => pad(d.getDate())
      return (d) => (n === 3 ? f.days?.[d.getDay()] : f.dayNames?.[d.getDay()]) ?? ''
    case 'M':
      if (n === 1) return (d) => String(d.getMonth() + 1)
      if (n === 2) return (d) => pad(d.getMonth() + 1)
      return (d) => (n === 3 ? f.months?.[d.getMonth()] : f.monthNames?.[d.getMonth()]) ?? pad(d.getMonth() + 1)
    case 'y':
      if (n <= 2) return (d) => (n === 1 ? String(d.getFullYear() % 100) : pad(d.getFullYear() % 100))
      return (d) => pad(d.getFullYear(), n)
    case 'h':
      return (d) => (n === 1 ? String(d.getHours() % 12 || 12) : pad(d.getHours() % 12 || 12))
    case 'H':
      return (d) => (n === 1 ? String(d.getHours()) : pad(d.getHours()))
    case 'm':
      return (d) => (n === 1 ? String(d.getMinutes()) : pad(d.getMinutes()))
    case 's':
      return (d) => (n === 1 ? String(d.getSeconds()) : pad(d.getSeconds()))
    case 't':
      return (d) => {
        const s = d.getHours() < 12 ? f.am : f.pm
        return n === 1 ? s.slice(0, 1) : s
      }
    default:
      return ch.repeat(n)
  }
}

/** Splits a .NET custom date/time format ("dd.MM.yyyy", "h:mm tt", "yyyy'-'MM") into literal text and fields. */
export function compileFormat(pattern: string, f: DateFormat): (d: Date) => string {
  const parts: Part[] = []
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]
    if (ch === "'" || ch === '"') {
      const end = pattern.indexOf(ch, i + 1)
      parts.push(pattern.slice(i + 1, end < 0 ? pattern.length : end))
      i = end < 0 ? pattern.length : end + 1
    } else if (ch === '\\') {
      parts.push(pattern[i + 1] ?? '')
      i += 2
    } else if (ch === '/') {
      parts.push(f.dateSep)
      i++
    } else if (ch === ':') {
      parts.push(f.timeSep)
      i++
    } else if ('dMyhHmst'.includes(ch)) {
      let n = 1
      while (pattern[i + n] === ch) n++
      parts.push(token(ch, n, f))
      i += n
    } else {
      parts.push(ch)
      i++
    }
  }
  return (d) => parts.map((p) => (typeof p === 'string' ? p : p(d))).join('')
}

/** Without the culture from the bridge (yet): ISO-like, as before. */
export const ISO_FORMAT: DateFormat = { date: 'yyyy-MM-dd', time: 'HH:mm', dateSep: '-', timeSep: ':', am: 'AM', pm: 'PM' }

/** A date and time formatter for the list's Date column. */
export function dateTimeFormatter(f: DateFormat): (ms: number) => string {
  const fmt = compileFormat(`${f.date} ${f.time}`, f)
  return (ms) => (ms ? fmt(new Date(ms)) : '')
}

/** The widest text the format gives (in characters), for the Date column's width. */
export function formatWidth(f: DateFormat): number {
  const fmt = compileFormat(`${f.date} ${f.time}`, f)
  // 28 Dec 22:58 (and 10:58 for 12-hour formats) gives two-digit fields everywhere.
  const samples = [new Date(2026, 11, 28, 22, 58), new Date(2026, 8, 28, 10, 58), new Date(2026, 4, 28, 10, 58)]
  return Math.max(...samples.map((d) => fmt(d).length))
}
