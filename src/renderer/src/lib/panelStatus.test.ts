// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { Entry } from '@shared/protocol'
import { formatBytes } from './entries'
import { countText, panelCounts, sizeText, statusTitle } from './panelStatus'

const file = (n: string, s: number, a = ''): Entry => ({ n, d: false, s, m: 0, a }) as Entry
const dir = (n: string, a = ''): Entry => ({ n, d: true, s: -1, m: 0, a }) as Entry

describe('panel status line', () => {
  const items = [dir('src'), dir('.git', 'h'), dir('docs'), file('a.txt', 1536), file('b.bin', 3 * 1024 ** 3), file('desktop.ini', 100, 'hs')]

  it('counts what is shown in words, with hidden items apart', () => {
    const c = panelCounts(items, new Set(), new Map(), false)
    expect(c).toMatchObject({ dirs: 2, files: 2, hidden: 2 })
    expect(countText(c, false)).toBe('2 folders, 2 files')
    expect(sizeText(c, false)).toBe('3.0 GB')
    expect(statusTitle(c, false)).toBe(`${formatBytes(3 * 1024 ** 3 + 1536)} bytes in total`)
  })

  it('counts hidden items when they are shown', () => {
    const c = panelCounts(items, new Set(), new Map(), true)
    expect(c).toMatchObject({ dirs: 3, files: 3, hidden: 0 })
  })

  it('names only the kinds selected, and the selected size of the total', () => {
    const c = panelCounts(items, new Set(['a.txt', 'src']), new Map([['src', 2048]]), false)
    expect(countText(c, true)).toBe('1 of 2 folders, 1 of 2 files selected')
    expect(sizeText(c, true)).toBe('3.5 KB of 3.0 GB')
    expect(countText(panelCounts(items, new Set(['a.txt']), new Map(), false), true)).toBe('1 of 2 files selected')
  })

  it('says singular, and empty', () => {
    expect(countText(panelCounts([file('x', 5)], new Set(), new Map(), false), false)).toBe('1 file')
    const none = panelCounts([], new Set(), new Map(), false)
    expect(countText(none, false)).toBe('Empty')
    expect(sizeText(none, false)).toBe('')
    expect(sizeText(panelCounts([dir('a')], new Set(), new Map(), false), false)).toBe('')
  })
})
