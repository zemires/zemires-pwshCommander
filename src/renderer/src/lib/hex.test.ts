// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import {
  BLOCK,
  BlockCache,
  byteChar,
  bytesText,
  CACHE_BLOCKS,
  charString,
  firstRowAt,
  fromBase64,
  hasBytes,
  hexOffset,
  MAX_SCROLL_PX,
  ROW_PX,
  scrollHeight,
  scrollTopFor,
  hexString,
  IN_FLIGHT,
  moveCursor,
  offsetDigits,
  parseOffset,
  rowCount,
  valuesAt,
  encode1252,
  encodeUtf16,
  parseHexQuery,
  toBase64,
  type FetchRange,
} from './hex'

describe('hex find queries (#165)', () => {
  const bytes = (q: string): number[][] | string | null => {
    const r = parseHexQuery(q)
    return r === null ? null : 'error' in r ? r.error : r.patterns.map((p) => Array.from(p))
  }
  it('reads hex pairs as bytes', () => {
    expect(bytes('4D 5A')).toEqual([[0x4d, 0x5a]])
    expect(bytes('4d5a90')).toEqual([[0x4d, 0x5a, 0x90]])
    expect(bytes(' 0x4D, 0x5A ')).toEqual([[0x4d, 0x5a]])
    expect(parseHexQuery('ff d8')).toMatchObject({ kind: 'hex', ignoreCase: false })
  })
  it('reads anything else as text in Windows-1252 and UTF-16LE, ignoring case', () => {
    expect(parseHexQuery('PNG')).toMatchObject({ kind: 'text', ignoreCase: true })
    expect(bytes('Ag')).toEqual([
      [0x41, 0x67],
      [0x41, 0, 0x67, 0],
    ])
    // "Ab" is a hex pair; in quotes it is text.
    expect(bytes('Ab')).toEqual([[0xab]])
    expect(bytes('"Ab"')).toEqual([
      [0x41, 0x62],
      [0x41, 0, 0x62, 0],
    ])
    // Odd digits, or letters past f, are text.
    expect(parseHexQuery('4d5')).toMatchObject({ kind: 'text' })
    expect(parseHexQuery('4d 5')).toMatchObject({ kind: 'text' })
    expect(parseHexQuery('zz')).toMatchObject({ kind: 'text' })
    // Quotes force text.
    expect(bytes('"cafe"')).toEqual([
      [0x63, 0x61, 0x66, 0x65],
      [0x63, 0, 0x61, 0, 0x66, 0, 0x65, 0],
    ])
    expect(parseHexQuery('cafe')).toMatchObject({ kind: 'hex' })
  })
  it('keeps UTF-16 only for characters Windows-1252 lacks', () => {
    expect(bytes('€é')).toEqual([
      [0x80, 0xe9],
      [0xac, 0x20, 0xe9, 0],
    ])
    expect(bytes('日本')).toEqual([[0xe5, 0x65, 0x2c, 0x67]])
  })
  it('refuses nothing to find and too long patterns', () => {
    expect(parseHexQuery('  ')).toBeNull()
    expect(bytes('00'.repeat(257))).toBe('At most 256 bytes')
    expect(bytes('日'.repeat(129))).toBe('At most 128 characters')
    // Long text still finds its Windows-1252 form when only the UTF-16 one is too long.
    expect(bytes('x'.repeat(200))).toEqual([Array(200).fill(0x78)])
  })
  it('encodes', () => {
    expect(Array.from(encode1252('Œ\u00a0ÿ')!)).toEqual([0x8c, 0xa0, 0xff])
    expect(encode1252('\u0081')).toBeNull()
    expect(Array.from(encodeUtf16('A'))).toEqual([0x41, 0])
    expect(toBase64(Uint8Array.of(0x4d, 0x5a))).toBe('TVo=')
  })
})

describe('hex rows', () => {
  it('counts rows and sizes the offset column', () => {
    expect(rowCount(0)).toBe(1)
    expect(rowCount(16)).toBe(1)
    expect(rowCount(17)).toBe(2)
    expect(offsetDigits(0xffffffff)).toBe(8)
    expect(offsetDigits(0x100000000)).toBe(16)
    expect(hexOffset(0x1f00, 8)).toBe('00001F00')
  })

  it('shows bytes as Windows-1252 characters, control and invisible ones as dots', () => {
    expect(byteChar(0x41)).toBe('A')
    expect(byteChar(0)).toBe('.')
    expect(byteChar(0x7f)).toBe('.')
    expect(byteChar(0x80)).toBe('€')
    expect(byteChar(0x81)).toBe('.')
    expect(byteChar(0x8e)).toBe('Ž')
    expect(byteChar(0x9d)).toBe('.')
    expect(byteChar(0x9f)).toBe('Ÿ')
    expect(byteChar(0xad)).toBe('.')
    expect(byteChar(0xe9)).toBe('é')
    // Every byte is one character, so the column stays aligned.
    for (let b = 0; b < 256; b++) expect(byteChar(b)).toHaveLength(1)
  })

  it('turns a binary file into text with its line ends', () => {
    expect(bytesText(Uint8Array.from([0x4d, 0x5a, 0, 9, 0x0d, 0x0a, 0x80]))).toBe('MZ·\t\r\n€')
  })

  it('copies bytes as hex or characters', () => {
    const b = Uint8Array.from([0x4d, 0x5a, 0x90, 0])
    expect(hexString(b)).toBe('4D 5A 90 00')
    expect(charString(b)).toBe('MZ..')
    expect(fromBase64('TVqQAA==')).toEqual(b)
  })
})

describe('scrolling', () => {
  it('scrolls by pixels while the file fits', () => {
    expect(scrollHeight(100)).toBe(100 * ROW_PX)
    expect(firstRowAt(ROW_PX * 3 + 5, 100, 400)).toEqual({ first: 3, shift: 5 })
    expect(scrollTopFor(3, 100, 400)).toBe(ROW_PX * 3)
  })

  it('scales the scrollbar for huge files, so the end is reachable', () => {
    const rows = 268_435_456 // 4 GiB
    const view = 400
    expect(scrollHeight(rows)).toBe(MAX_SCROLL_PX)
    expect(firstRowAt(0, rows, view)).toEqual({ first: 0, shift: 0 })
    const last = firstRowAt(MAX_SCROLL_PX - view, rows, view).first
    expect(last).toBe(rows - view / ROW_PX)
    // Round trip within a row's share of a pixel.
    const mid = 123_456_789
    expect(Math.abs(firstRowAt(scrollTopFor(mid, rows, view), rows, view).first - mid)).toBeLessThan(rows / MAX_SCROLL_PX + 1)
  })

  it('knows which paths have bytes', () => {
    expect(hasBytes('FileSystem', false)).toBe(true)
    expect(hasBytes('Archive', undefined)).toBe(true)
    expect(hasBytes('Azure', true)).toBe(true)
    expect(hasBytes('PcScript', false)).toBe(false)
    expect(hasBytes('', undefined)).toBe(false)
  })
})

describe('go to offset', () => {
  const size = 0x10000
  it('reads hex, decimal, relative and percentages', () => {
    expect(parseOffset('0x1F00', 0, size)).toBe(0x1f00)
    expect(parseOffset('1f00h', 0, size)).toBe(0x1f00)
    expect(parseOffset('7936', 0, size)).toBe(7936)
    expect(parseOffset(' 1 000 ', 0, size)).toBe(1000)
    expect(parseOffset('+100', 50, size)).toBe(150)
    expect(parseOffset('-0x10', 0x20, size)).toBe(0x10)
    expect(parseOffset('50%', 0, size)).toBe(0x8000)
  })

  it('clamps into the file and refuses anything else', () => {
    expect(parseOffset('-5', 2, size)).toBe(0)
    expect(parseOffset('0xFFFFFF', 0, size)).toBe(size - 1)
    expect(parseOffset('200%', 0, size)).toBe(size - 1)
    expect(parseOffset('10', 0, 0)).toBe(0)
    for (const bad of ['', 'x', '0x', '1.5', '+50%', 'abc']) expect(parseOffset(bad, 0, size)).toBeNull()
  })
})

describe('cursor', () => {
  const size = 40 // two full rows and 8 bytes
  it('moves by byte, row, page and to the ends', () => {
    expect(moveCursor(5, 'right', 10, size)).toBe(6)
    expect(moveCursor(0, 'left', 10, size)).toBe(0)
    expect(moveCursor(5, 'down', 10, size)).toBe(21)
    expect(moveCursor(21, 'home', 10, size)).toBe(16)
    expect(moveCursor(21, 'end', 10, size)).toBe(31)
    expect(moveCursor(33, 'end', 10, size)).toBe(39)
    expect(moveCursor(21, 'start', 10, size)).toBe(0)
    expect(moveCursor(3, 'finish', 10, size)).toBe(39)
  })

  it('keeps its column past the ends where the row has it', () => {
    expect(moveCursor(21, 'up', 10, size)).toBe(5)
    expect(moveCursor(5, 'up', 10, size)).toBe(5)
    expect(moveCursor(21, 'pageUp', 10, size)).toBe(5)
    expect(moveCursor(5, 'pageDown', 10, size)).toBe(37)
    expect(moveCursor(28, 'down', 10, size)).toBe(39)
    expect(moveCursor(38, 'down', 10, size)).toBe(38)
  })
})

describe('values at the cursor', () => {
  it('reads 8, 16 and 32 bits both ways', () => {
    const v = Object.fromEntries(valuesAt(Uint8Array.from([0xff, 0x01, 0, 0])).map((x) => [x.label, x.value]))
    expect(v.u8).toBe('255')
    expect(v.i8).toBe('-1')
    expect(v.u16).toBe('511 · BE 65281')
    expect(v.i16).toBe('511 · BE -255')
    expect(v.u32).toBe('511 · BE 4278255616')
  })

  it('leaves out what the file is too short for', () => {
    const v = valuesAt(Uint8Array.from([7, 8]))
    expect(v.find((x) => x.label === 'u16')?.value).toBe('2055 · BE 1800')
    expect(v.find((x) => x.label === 'u32')?.value).toBeNull()
  })
})

describe('block cache', () => {
  function fake(size: number): { fetch: FetchRange; calls: number[]; settle: (i?: number) => void; fail: (msg: string) => void } {
    const calls: number[] = []
    const pending: { offset: number; ok: (r: Awaited<ReturnType<FetchRange>>) => void; no: (e: Error) => void }[] = []
    return {
      calls,
      fetch: (offset, length) =>
        new Promise((ok, no) => {
          calls.push(offset / BLOCK)
          pending.push({
            offset,
            ok: () => ok({ size, offset, bytes: Uint8Array.from({ length: Math.min(length, size - offset) }, (_, i) => (offset + i) & 0xff) }),
            no,
          })
          void length
        }),
      settle: (i = 0) => pending.splice(i, 1)[0].ok(undefined as never),
      fail: (msg) => pending.splice(0, 1)[0].no(new Error(msg)),
    }
  }
  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

  it('reads the blocks in view, at most a few at once, the latest wish first', async () => {
    const f = fake(BLOCK * 10)
    let changes = 0
    const c = new BlockCache(f.fetch, () => changes++, BLOCK * 10)
    c.want(0, BLOCK * 3)
    expect(f.calls).toEqual([0, 1].slice(0, IN_FLIGHT))
    c.want(BLOCK * 8, BLOCK * 9)
    f.settle()
    await tick()
    expect(changes).toBe(1)
    expect(c.byte(5)).toBe(5)
    // Block 8 was asked for later, so it goes before block 2.
    expect(f.calls).toEqual([0, 1, 8])
    expect(c.bytes(BLOCK - 2, 4)).toEqual(Uint8Array.from([0xfe, 0xff]))
  })

  it('remembers failures and the real size', async () => {
    const f = fake(100)
    const c = new BlockCache(f.fetch, () => {}, BLOCK * 3)
    c.want(0, 10)
    f.settle()
    await tick()
    expect(c.size).toBe(100)
    c.want(BLOCK, BLOCK + 1)
    expect(f.calls).toEqual([0])
    const g = fake(BLOCK * 2)
    const d = new BlockCache(g.fetch, () => {}, BLOCK * 2)
    d.want(0, 1)
    g.fail('gone')
    await tick()
    expect(d.error(3)).toBe('gone')
    d.want(0, 1)
    expect(g.calls).toEqual([0])
  })

  it('keeps a bounded number of blocks', async () => {
    const n = CACHE_BLOCKS + 3
    const f = fake(BLOCK * n)
    const c = new BlockCache(f.fetch, () => {}, BLOCK * n)
    for (let i = 0; i < n; i++) {
      c.want(i * BLOCK, i * BLOCK + 1)
      f.settle()
      await tick()
    }
    expect(c.block(0)).toBeUndefined()
    expect(c.block(n - 1)).toBeDefined()
  })

  it('drops replies after dispose', async () => {
    const f = fake(BLOCK)
    let changes = 0
    const c = new BlockCache(f.fetch, () => changes++, BLOCK)
    c.want(0, 1)
    c.dispose()
    f.settle()
    await tick()
    expect(changes).toBe(0)
  })
})
