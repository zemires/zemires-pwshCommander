// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it, vi } from 'vitest'
import { mediaUrl } from '@shared/media'
import { parseLastPaths, parseThumbSize, THUMB_DEFAULT, THUMB_MAX, THUMB_MIN } from '@shared/ipc'
import { clampCursor, moveTarget, type CursorMove } from './cursor'
import { clampThumb, RETRY_MAX, RETRY_MS, stepThumb, ThumbLoader, thumbBucket, thumbKey, thumbRequest } from './thumbs'

describe('gallery grid cursor (#163)', () => {
  // 10 items in rows of 4: 0-3, 4-7, 8-9.
  const to = (move: CursorMove, from: number, page = 2): number => clampCursor(moveTarget(move, from, 10, page, 4), 10)

  it('moves by rows and columns', () => {
    expect(to('cursorRight', 1)).toBe(2)
    expect(to('cursorRight', 3)).toBe(4) // on to the next row, as reading order goes
    expect(to('cursorRight', 9)).toBe(9)
    expect(to('cursorLeft', 4)).toBe(3)
    expect(to('cursorLeft', 0)).toBe(0)
    expect(to('cursorDown', 1)).toBe(5)
    expect(to('cursorUp', 6)).toBe(2)
  })

  it('stays in the first row going up, and lands on the last item going down past it', () => {
    expect(to('cursorUp', 2)).toBe(2)
    expect(to('cursorDown', 5)).toBe(9) // column 1 of the last row
    expect(to('cursorDown', 6)).toBe(9) // no column 2 there: the last item
    expect(to('cursorDown', 9)).toBe(9)
    expect(to('cursorDown', 8)).toBe(8)
  })

  it('pages by rows, keeping the column', () => {
    expect(to('pageDown', 1)).toBe(9)
    expect(to('pageDown', 0, 1)).toBe(4)
    expect(to('pageUp', 9)).toBe(1)
    expect(to('pageUp', 5, 5)).toBe(1)
    expect(to('home', 7)).toBe(0)
    expect(to('end', 2)).toBe(9)
  })

  it('leaves the list (one column) as it was; Left and Right do nothing there', () => {
    expect(moveTarget('cursorDown', 3, 10, 5)).toBe(4)
    expect(moveTarget('pageUp', 3, 10, 5)).toBe(-2)
    expect(moveTarget('cursorLeft', 3, 10, 5)).toBe(3)
    expect(moveTarget('cursorRight', 3, 10, 5, 1)).toBe(3)
  })
})

describe('gallery thumbnails (#163)', () => {
  it('asks for files on disk, images in zips and icons elsewhere', () => {
    const f = { n: 'a.jpg', s: 10, m: 5 }
    expect(thumbRequest(f, 'C:\\pics', 'FileSystem')).toEqual({ path: 'C:\\pics\\a.jpg', kind: 'file' })
    expect(thumbRequest({ ...f, n: 'a.txt' }, 'C:\\pics', 'FileSystem')).toEqual({ path: 'C:\\pics\\a.txt', kind: 'file' })
    expect(thumbRequest(f, 'C:\\x.zip\\sub', 'Archive')).toEqual({ path: 'C:\\x.zip\\sub\\a.jpg', kind: 'file' })
    expect(thumbRequest({ ...f, n: 'a.mp4' }, 'C:\\x.zip', 'Archive')).toEqual({ path: 'a.mp4', kind: 'ext' })
    expect(thumbRequest(f, 'Az:\\t\\s\\a\\c', 'Azure')).toEqual({ path: 'a.jpg', kind: 'ext' })
    expect(thumbRequest({ ...f, d: true }, 'C:\\pics', 'FileSystem')).toEqual({ path: 'folder', kind: 'dir' })
  })

  it('keys files by size and time, icons by type', () => {
    const e = { n: 'A.JPG', s: 10, m: 5 }
    expect(thumbKey({ path: 'C:\\A.JPG', kind: 'file' }, e, 128)).toBe('c:\\a.jpg|10|5|128')
    expect(thumbKey({ path: 'A.JPG', kind: 'ext' }, e, 128)).toBe('ext:.jpg|128')
    expect(thumbKey({ path: 'Makefile', kind: 'ext' }, e, 64)).toBe('ext:|64')
    expect(thumbKey({ path: 'folder', kind: 'dir' }, e, 64)).toBe('dir|64')
  })

  it('picks the bucket for the screen and steps the size', () => {
    expect(thumbBucket(48)).toBe(64)
    expect(thumbBucket(128)).toBe(128)
    expect(thumbBucket(128, 1.5)).toBe(192)
    expect(thumbBucket(512, 2)).toBe(512)
    expect(stepThumb(128, 1)).toBe(160)
    expect(stepThumb(130, -1)).toBe(128)
    expect(stepThumb(THUMB_MAX, 1)).toBe(THUMB_MAX)
    expect(stepThumb(THUMB_MIN, -1)).toBe(THUMB_MIN)
    expect(clampThumb(9999)).toBe(THUMB_MAX)
    expect(clampThumb(10.4)).toBe(THUMB_MIN)
  })

  it('saves each panel’s view and size', () => {
    expect(parseThumbSize(200.4)).toBe(200)
    expect(parseThumbSize(1)).toBe(THUMB_MIN)
    expect(parseThumbSize('x')).toBeUndefined()
    expect(parseLastPaths({ left: 'C:\\', right: 'D:\\', leftView: 'gallery', leftThumbSize: 9999, rightThumbSize: 96 })).toMatchObject({
      leftView: 'gallery',
      leftThumbSize: THUMB_MAX,
      rightThumbSize: 96,
    })
    expect(THUMB_DEFAULT).toBe(96)
  })

  it('loads what is on screen in batches, dropping what scrolled away', async () => {
    const calls: string[][] = []
    const gates: (() => void)[] = []
    const loader = new ThumbLoader(async (items) => {
      calls.push(items.map((i) => i.path))
      await new Promise<void>((r) => gates.push(r))
      return { thumbs: items.map((i) => (i.path.endsWith('.txt') ? null : `C:\\t\\${i.path}.png`)) }
    })
    const w = (p: string) => ({ key: p, req: { path: p, kind: 'file' as const } })
    loader.want(Array.from({ length: 30 }, (_, i) => w(`f${i}.jpg`)), 128)
    expect(calls.map((c) => c.length)).toEqual([12, 12]) // two batches at once
    loader.want([w('f0.jpg'), w('n.txt'), w('n.txt')], 128) // scrolled: the rest of the 30 is dropped
    gates.splice(0).forEach((g) => g())
    await new Promise((r) => setTimeout(r, 0))
    expect(calls[2]).toEqual(['n.txt'])
    gates.splice(0).forEach((g) => g())
    await new Promise((r) => setTimeout(r, 0))
    expect(loader.get('f0.jpg')).toBe(mediaUrl('C:\\t\\f0.jpg.png'))
    expect(loader.get('n.txt')).toBe('')
    expect(loader.get('f29.jpg')).toBeUndefined()
    expect(loader.getVersion()).toBe(3)
  })

  it('asks again for thumbnails Windows is still making (OneDrive), while they are on screen', async () => {
    vi.useFakeTimers()
    try {
      const calls: string[][] = []
      let ready = 0 // how many asks until a.jpg's picture is there
      const loader = new ThumbLoader(async (items) => {
        calls.push(items.map((i) => i.path))
        ready--
        const pending = ready > 0 ? items.map((_, i) => i) : []
        return { thumbs: items.map((i) => (pending.length ? 'C:\\t\\icon-jpg.png' : `C:\\t\\${i.path}.png`)), pending }
      })
      const w = (p: string) => ({ key: p, req: { path: p, kind: 'file' as const } })
      ready = 3
      loader.want([w('a.jpg')], 96)
      await vi.advanceTimersByTimeAsync(0)
      expect(loader.get('a.jpg')).toBe(mediaUrl('C:\\t\\icon-jpg.png')) // the icon meanwhile
      await vi.advanceTimersByTimeAsync(RETRY_MS)
      await vi.advanceTimersByTimeAsync(RETRY_MS)
      expect(calls).toEqual([['a.jpg'], ['a.jpg'], ['a.jpg']])
      expect(loader.get('a.jpg')).toBe(mediaUrl('C:\\t\\a.jpg.png'))
      await vi.advanceTimersByTimeAsync(RETRY_MS * 3)
      expect(calls).toHaveLength(3) // done: not asked again

      // Scrolled away: not asked again until it is on screen once more.
      ready = 100
      loader.want([w('b.jpg')], 96)
      await vi.advanceTimersByTimeAsync(0)
      loader.want([w('c.jpg')], 96)
      await vi.advanceTimersByTimeAsync(RETRY_MS * 3)
      expect(calls.flat().filter((p) => p === 'b.jpg')).toHaveLength(1)
      // At most RETRY_MAX asks after the first.
      await vi.advanceTimersByTimeAsync(RETRY_MS * (RETRY_MAX + 5))
      expect(calls.flat().filter((p) => p === 'c.jpg')).toHaveLength(RETRY_MAX + 1)
    } finally {
      vi.useRealTimers()
    }
  })
})
