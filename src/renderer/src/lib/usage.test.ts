// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { Entry, UsageEvent, UsageNode } from '@shared/protocol'
import { UP } from './entries'
import {
  barShare,
  cellTitle,
  insideRoot,
  largest,
  levelView,
  nextUsageSort,
  percentText,
  progressText,
  sortUsage,
  USAGE_SORT,
  usageCell,
} from './usage'

const dir = (n: string, a = ''): Entry => ({ n, d: true, s: -1, m: 0, a })
const file = (n: string, s: number, a = ''): Entry => ({ n, d: false, s, m: 0, a })
const node = (n: string, size: number, done = true): UsageNode => ({ n, size, length: size, files: 1, folders: 0, inaccessible: 0, done })
const ev = (patch: Partial<UsageEvent> = {}): UsageEvent => ({
  t: 'usage',
  walk: 1,
  done: false,
  running: true,
  stopped: false,
  size: 3 * 1024 ** 3,
  length: 0,
  files: 1234567,
  folders: 890,
  inaccessible: 0,
  ms: 14_000,
  ...patch,
})

const level = levelView(
  {
    walk: 1,
    path: 'C:\\data',
    inside: true,
    node: { ...node('data', 1000), files: 9 },
    dirs: [node('Big', 700), node('small', 50, false)],
    files: [{ n: 'Video.mp4', size: 200, length: 190 }],
  },
  null,
)!

describe('disk usage view', () => {
  it('knows which paths are in the walked tree', () => {
    expect(insideRoot('C:\\data', 'C:\\data')).toBe(true)
    expect(insideRoot('C:\\data\\', 'c:\\DATA\\sub')).toBe(true)
    expect(insideRoot('C:\\data', 'C:\\database')).toBe(false)
    expect(insideRoot('C:\\data', 'C:\\')).toBe(false)
  })

  it('reads folders from the tree and files from the read files, by name ignoring case', () => {
    expect(usageCell(dir('big'), level)).toMatchObject({ size: 700, counting: false })
    expect(usageCell(dir('small'), level)).toMatchObject({ size: 50, counting: true })
    expect(usageCell(file('video.MP4', 190), level)).toMatchObject({ size: 200, length: 190 })
    // A folder the tree does not have (a junction) has no size; it is counting only while the folder is.
    expect(usageCell(dir('link'), level)).toMatchObject({ size: null, counting: false })
    expect(usageCell(UP, level).size).toBeNull()
  })

  it('keeps the files of the same folder when a level comes without them', () => {
    const again = levelView({ walk: 1, path: 'c:\\data', inside: true, node: node('data', 1100), dirs: [] }, level)!
    expect(again.files?.get('video.mp4')?.size).toBe(200)
    const other = levelView({ walk: 1, path: 'C:\\other', inside: true, node: node('other', 1), dirs: [] }, level)!
    expect(other.files).toBeNull()
    expect(levelView({ walk: 1, path: 'D:\\', inside: false }, level)).toBeNull()
  })

  it('sorts files and folders together by size on disk, then by name', () => {
    const items = [file('a.txt', 5), dir('small'), dir('Big'), file('Video.mp4', 190), file('b.txt', 5), file('.h', 1, 'h')]
    expect(sortUsage(items, level, USAGE_SORT, false).map((e) => e.n)).toEqual(['Big', 'Video.mp4', 'small', 'a.txt', 'b.txt'])
    expect(sortUsage(items, level, { key: 'size', desc: false }, true).map((e) => e.n)).toEqual(['.h', 'a.txt', 'b.txt', 'small', 'Video.mp4', 'Big'])
    expect(sortUsage(items, level, { key: 'name', desc: false }, false).map((e) => e.n)).toEqual(['a.txt', 'b.txt', 'Big', 'small', 'Video.mp4'])
    // Before the level is there: files by their length, folders last.
    expect(sortUsage([dir('x'), file('f', 3)], null, USAGE_SORT, false).map((e) => e.n)).toEqual(['f', 'x'])
  })

  it('header clicks: size starts descending, name ascending, again reverses', () => {
    expect(nextUsageSort(USAGE_SORT, 'size')).toEqual({ key: 'size', desc: false })
    expect(nextUsageSort(USAGE_SORT, 'name')).toEqual({ key: 'name', desc: false })
    expect(nextUsageSort({ key: 'name', desc: false }, 'size')).toEqual({ key: 'size', desc: true })
    expect(nextUsageSort({ key: 'name', desc: false }, 'time')).toEqual({ key: 'size', desc: true })
  })

  it('bars relative to the largest item, percentages of the folder', () => {
    const entries = [UP, dir('Big'), file('Video.mp4', 190), dir('small')]
    expect(largest(entries, level)).toBe(700)
    expect(barShare(350, 700)).toBe(0.5)
    expect(barShare(null, 700)).toBe(0)
    expect(barShare(10, 0)).toBe(0)
    expect(percentText(700, 1000)).toBe('70 %')
    expect(percentText(50, 1000)).toBe('5.0 %')
    expect(percentText(1, 100000)).toBe('< 0.1 %')
    expect(percentText(0, 1000)).toBe('0 %')
    expect(percentText(null, 1000)).toBe('')
  })

  it('says how far the walk is', () => {
    expect(progressText(null)).toBe('Counting…')
    expect(progressText(ev())).toBe('Counting… 1 234 567 files, 890 folders, 3.0 GB · 0:14')
    expect(progressText(ev({ done: true, running: false, ms: 1234 }))).toBe('1 234 567 files, 890 folders, 3.0 GB in 1.2 s')
    expect(progressText(ev({ stopped: true }))).toMatch(/^Stopped: /)
    expect(progressText(ev({ done: true, running: true, ms: 500 }))).toMatch(/updating…$/)
  })

  it('a row tooltip has both sizes and the counts', () => {
    expect(cellTitle(usageCell(dir('small'), level))).toBe('Size on disk: 50 bytes\nSize: 50 bytes\n1 files, 0 folders\nStill counting')
    expect(cellTitle(usageCell(UP, level))).toBeUndefined()
  })
})
