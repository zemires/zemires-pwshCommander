// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { DateFormat } from '@shared/protocol'
import { compileFormat, dateTimeFormatter, formatWidth, ISO_FORMAT } from './dateFormat'
import { listMetrics } from './layout'

const deCH: DateFormat = { date: 'dd.MM.yyyy', time: 'HH:mm', dateSep: '.', timeSep: ':', am: 'AM', pm: 'PM' }
const enUS: DateFormat = {
  date: 'M/d/yyyy',
  time: 'h:mm tt',
  dateSep: '/',
  timeSep: ':',
  am: 'AM',
  pm: 'PM',
  months: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
}
const at = (y: number, mo: number, d: number, h: number, mi: number): number => new Date(y, mo - 1, d, h, mi).getTime()

describe('regional date format', () => {
  it('formats the culture short date and time patterns', () => {
    expect(dateTimeFormatter(deCH)(at(2026, 6, 8, 14, 5))).toBe('08.06.2026 14:05')
    expect(dateTimeFormatter(enUS)(at(2026, 6, 8, 14, 5))).toBe('6/8/2026 2:05 PM')
    expect(dateTimeFormatter(enUS)(at(2026, 6, 8, 0, 5))).toBe('6/8/2026 12:05 AM')
    expect(dateTimeFormatter(ISO_FORMAT)(at(2026, 6, 8, 9, 5))).toBe('2026-06-08 09:05')
    expect(dateTimeFormatter(deCH)(0)).toBe('')
  })

  it('maps separators, quotes, escapes and month names', () => {
    const f = { ...enUS, dateSep: '-' }
    const d = new Date(2026, 0, 3, 7, 9, 4)
    expect(compileFormat('yyyy/MM/dd', f)(d)).toBe('2026-01-03')
    expect(compileFormat("d MMM yy 'at' H\\h", f)(d)).toBe('3 Jan 26 at 7h')
    expect(compileFormat('HH:mm:ss t', f)(d)).toBe('07:09:04 A')
  })

  it('sizes the Date column to the format', () => {
    expect(formatWidth(deCH)).toBe(16)
    expect(formatWidth(enUS)).toBe(19)
    const wide = listMetrics(13, false, [], formatWidth(enUS)).columns
    const narrow = listMetrics(13, false, [], formatWidth(deCH)).columns
    expect(wide).not.toBe(narrow)
  })
})
