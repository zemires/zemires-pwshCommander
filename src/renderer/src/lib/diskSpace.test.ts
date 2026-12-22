// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { percentText, shortSize, spaceLevel, spaceText, spaceTitle, usedShare } from './diskSpace'

const GB = 1024 ** 3

describe('disk space', () => {
  it('shortens sizes in units of 1024', () => {
    expect(shortSize(0)).toBe('0 B')
    expect(shortSize(512)).toBe('512 B')
    expect(shortSize(1536)).toBe('1.5 KB')
    expect(shortSize(9.5 * GB)).toBe('9.5 GB')
    expect(shortSize(9.97 * GB)).toBe('10 GB')
    expect(shortSize(476.4 * GB)).toBe('476 GB')
    expect(shortSize(2 * 1024 * GB)).toBe('2.0 TB')
  })

  it('writes the header text', () => {
    expect(spaceText({ free: 120 * GB, used: 356 * GB, total: 476 * GB })).toBe('120 GB free of 476 GB')
    expect(spaceText(null)).toBe('')
    expect(spaceText(undefined)).toBe('')
    expect(spaceText({ free: 0, used: 0, total: 0 })).toBe('')
  })

  it('gives the exact values in bytes on hover', () => {
    // Grouped like the status bar (formatBytes: a thin space).
    const title = (s: Parameters<typeof spaceTitle>[0]): string => spaceTitle(s).replace(/ /g, ' ')
    expect(title({ free: 128_849_018_880, used: 382_252_449_792, total: 511_101_468_672 })).toBe(
      [
        'Free:  128 849 018 880 bytes (120 GB, 25%)',
        'Used:  382 252 449 792 bytes (356 GB, 75%)',
        'Total: 511 101 468 672 bytes (476 GB)',
      ].join('\n'),
    )
    expect(title({ free: 5, used: 1019, total: 1024 }).split('\n')).toEqual([
      'Free:  5 bytes (5 B, 0.5%)',
      'Used:  1 019 bytes (1019 B, 99.5%)',
      'Total: 1 024 bytes (1.0 KB)',
    ])
    expect(spaceTitle(null)).toBe('')
  })

  it('writes percentages with a decimal only near either end', () => {
    expect(percentText(25, 100)).toBe('25%')
    expect(percentText(46, 1000)).toBe('4.6%')
    expect(percentText(0, 100)).toBe('0%')
    expect(percentText(100, 100)).toBe('100%')
    expect(percentText(1, 0)).toBe('')
  })

  it('colours the bar by the used share', () => {
    const s = (free: number) => ({ free, used: 100 - free, total: 100 })
    expect(spaceLevel(s(60))).toBe('ok')
    expect(spaceLevel(s(30))).toBe('ok')
    expect(spaceLevel(s(29.9))).toBe('warn')
    expect(spaceLevel(s(10))).toBe('warn')
    expect(spaceLevel(s(9.9))).toBe('crit')
    expect(spaceLevel({ free: 0, used: 0, total: 0 })).toBe('ok')
    expect(usedShare(s(25))).toBe(0.75)
    expect(usedShare({ free: 0, used: 0, total: 0 })).toBe(0)
  })
})
