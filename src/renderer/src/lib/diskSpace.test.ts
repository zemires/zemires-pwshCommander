import { describe, expect, it } from 'vitest'
import { shortSize, spaceText, spaceTitle } from './diskSpace'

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
        'Free:  128 849 018 880 bytes (120 GB)',
        'Used:  382 252 449 792 bytes (356 GB)',
        'Total: 511 101 468 672 bytes (476 GB)',
      ].join('\n'),
    )
    expect(title({ free: 5, used: 1019, total: 1024 }).split('\n')).toEqual([
      'Free:  5 bytes (5 B)',
      'Used:  1 019 bytes (1019 B)',
      'Total: 1 024 bytes (1.0 KB)',
    ])
    expect(spaceTitle(null)).toBe('')
  })
})
