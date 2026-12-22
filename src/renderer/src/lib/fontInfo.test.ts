// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { parseNameTable, readFontInfo, type ReadBytes } from './fontInfo'

/** A `name` table with the given records: [platform, encoding, language, nameID, text]. */
function nameTable(records: [number, number, number, number, string][]): Uint8Array {
  const data: number[] = []
  const recs: number[][] = []
  for (const [p, e, l, id, text] of records) {
    const bytes = p === 1 ? Array.from(text, (c) => c.charCodeAt(0)) : Array.from(text).flatMap((c) => [c.charCodeAt(0) >> 8, c.charCodeAt(0) & 0xff])
    recs.push([p, e, l, id, bytes.length, data.length])
    data.push(...bytes)
  }
  const head = [0, records.length, 6 + records.length * 12]
  const out: number[] = []
  const push16 = (v: number): void => void out.push(v >> 8, v & 0xff)
  head.forEach(push16)
  recs.forEach((r) => r.forEach(push16))
  return new Uint8Array([...out, ...data])
}

const be16 = (v: number): number[] => [v >> 8, v & 0xff]
const be32 = (v: number): number[] => [(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]
const tagBytes = (t: string): number[] => Array.from(t, (c) => c.charCodeAt(0))

/** An sfnt file holding a dummy table (`pad` bytes) and `name`. */
function sfnt(name: Uint8Array, sig = [0, 1, 0, 0], pad = 4): Uint8Array {
  const dirEnd = 12 + 2 * 16
  const dummy = Array(pad).fill(7)
  const nameAt = dirEnd + dummy.length
  return new Uint8Array([
    ...sig, ...be16(2), 0, 32, 0, 1, 0, 0,
    ...tagBytes('head'), ...be32(0), ...be32(dirEnd), ...be32(dummy.length),
    ...tagBytes('name'), ...be32(0), ...be32(nameAt), ...be32(name.length),
    ...dummy, ...name,
  ])
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function woff(name: Uint8Array): Promise<Uint8Array> {
  const comp = await deflate(name)
  const at = 44 + 20
  const header = [...tagBytes('wOFF'), 0, 1, 0, 0, ...be32(at + comp.length), ...be16(1), ...be16(0), ...Array(28).fill(0)]
  return new Uint8Array([...header, ...tagBytes('name'), ...be32(at), ...be32(comp.length), ...be32(name.length), ...be32(0), ...comp])
}

/** Reads from `bytes`, counting the bytes asked for. */
function reader(bytes: Uint8Array): ReadBytes & { asked: number } {
  const r = (async (offset: number, length: number) => {
    r.asked += length
    return bytes.slice(offset, offset + length)
  }) as ReadBytes & { asked: number }
  r.asked = 0
  return r
}

const NAMES = nameTable([
  [1, 0, 0, 1, 'Mac Family'],
  [3, 1, 0x407, 1, 'Deutsch'],
  [3, 1, 0x409, 1, 'Fira Code'],
  [3, 1, 0x409, 2, 'Bold'],
  [3, 1, 0x409, 4, 'Fira Code Bold'],
  [3, 1, 0x409, 5, 'Version 6.002'],
])

describe('font names', () => {
  it('prefers Windows US English records and strips "Version"', () => {
    expect(parseNameTable(NAMES)).toEqual({ family: 'Fira Code', style: 'Bold', full: 'Fira Code Bold', version: '6.002' })
  })

  it('takes the typographic family over the legacy one, and Mac Roman as a fallback', () => {
    expect(parseNameTable(nameTable([[1, 0, 0, 1, 'Caf\x8e'], [3, 1, 0x409, 16, 'Inter'], [3, 1, 0x409, 1, 'Inter Light']]))?.family).toBe('Inter')
    expect(parseNameTable(nameTable([[1, 0, 0, 1, 'Caf\x8e']]))?.family).toBe('Café')
    expect(parseNameTable(nameTable([[3, 1, 0x409, 5, '1.0']]))).toBeNull()
  })

  it('reads the name table of TrueType, OpenType and WOFF files', async () => {
    expect((await readFontInfo(reader(sfnt(NAMES))))?.family).toBe('Fira Code')
    expect((await readFontInfo(reader(sfnt(NAMES, tagBytes('OTTO')))))?.style).toBe('Bold')
    expect((await readFontInfo(reader(await woff(NAMES))))?.full).toBe('Fira Code Bold')
  })

  it('gives null for other files and WOFF2', async () => {
    expect(await readFontInfo(reader(new TextEncoder().encode('not a font at all')))).toBeNull()
    expect(await readFontInfo(reader(new Uint8Array([...tagBytes('wOF2'), ...Array(60).fill(0)])))).toBeNull()
    expect(await readFontInfo(reader(new Uint8Array(4)))).toBeNull()
  })

  it('reads the directory and the name table only, not the whole font', async () => {
    const bytes = sfnt(NAMES, undefined, 500_000)
    const read = reader(bytes)
    expect((await readFontInfo(read))?.family).toBe('Fira Code')
    expect(read.asked).toBe(12 + 2 * 16 + NAMES.length)
  })
})
