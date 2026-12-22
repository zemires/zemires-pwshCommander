// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The names of a font file for the F3 viewer's font preview (#169): its `name` table, read in pieces through the
// viewer's byte reads, so a large font is never read whole. TrueType/OpenType (sfnt) and WOFF (zlib tables); WOFF2
// compresses its tables together with Brotli, so it gives no names (the preview still shows it). Pure.

export interface FontInfo {
  family: string
  style: string
  full: string
  version: string
}

/** Reads `length` bytes at `offset` (fewer at the end of the file). */
export type ReadBytes = (offset: number, length: number) => Promise<Uint8Array>

const u16 = (b: Uint8Array, at: number): number => (b[at] << 8) | b[at + 1]
const u32 = (b: Uint8Array, at: number): number => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0
const tag = (b: Uint8Array, at: number): string => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3])

/** A `name` table larger than this is not read. */
const NAME_MAX = 1024 * 1024

/** The names in a font file, or null when it is no TrueType/OpenType/WOFF font or has no `name` table. */
export async function readFontInfo(read: ReadBytes): Promise<FontInfo | null> {
  const head = await read(0, 12)
  if (head.length < 12) return null
  const sig = tag(head, 0)
  if (sig === 'wOFF') {
    const header = await read(0, 44)
    const count = u16(header, 12)
    const dir = await read(44, count * 20)
    for (let i = 0; i < count && (i + 1) * 20 <= dir.length; i++) {
      const at = i * 20
      if (tag(dir, at) !== 'name') continue
      const [offset, compLength, origLength] = [u32(dir, at + 4), u32(dir, at + 8), u32(dir, at + 12)]
      if (origLength > NAME_MAX || compLength > NAME_MAX) return null
      const data = await read(offset, compLength)
      return parseNameTable(compLength < origLength ? await inflate(data) : data)
    }
    return null
  }
  // TrueType 0x00010000, 'true', OpenType CFF 'OTTO'.
  if (sig !== '\0\x01\0\0' && sig !== 'true' && sig !== 'OTTO') return null
  const count = u16(head, 4)
  const dir = await read(12, count * 16)
  for (let i = 0; i < count && (i + 1) * 16 <= dir.length; i++) {
    const at = i * 16
    if (tag(dir, at) !== 'name') continue
    const length = u32(dir, at + 12)
    if (length > NAME_MAX) return null
    return parseNameTable(await read(u32(dir, at + 8), length))
  }
  return null
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Mac Roman bytes 0x80–0xFF. */
const MAC_ROMAN =
  'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»… ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ'

/**
 * The family, style, full name and version from a `name` table. Windows records (UTF-16BE) are preferred, in US
 * English first; Mac Roman records are the fallback. The typographic family and style (IDs 16, 17) win over the
 * legacy ones (1, 2), which group a large family into four styles.
 */
export function parseNameTable(t: Uint8Array): FontInfo | null {
  if (t.length < 6) return null
  const count = u16(t, 2)
  const strings = u16(t, 4)
  // nameID → [rank, text]: the lower rank wins.
  const best = new Map<number, [number, string]>()
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 12
    if (at + 12 > t.length) break
    const [platform, encoding, language, id, length, offset] = [0, 2, 4, 6, 8, 10].map((o) => u16(t, at + o))
    if (![1, 2, 4, 5, 16, 17].includes(id)) continue
    const start = strings + offset
    if (start + length > t.length) continue
    const bytes = t.subarray(start, start + length)
    let rank: number
    let text: string
    if (platform === 3 || platform === 0) {
      rank = platform === 3 && language === 0x409 ? 0 : platform === 3 ? 1 : 2
      text = ''
      for (let k = 0; k + 1 < bytes.length; k += 2) text += String.fromCharCode(u16(bytes, k))
    } else if (platform === 1 && encoding === 0) {
      rank = language === 0 ? 3 : 4
      text = Array.from(bytes, (c) => (c < 0x80 ? String.fromCharCode(c) : MAC_ROMAN[c - 0x80])).join('')
    } else continue
    text = text.trim()
    const had = best.get(id)
    if (text && (!had || rank < had[0])) best.set(id, [rank, text])
  }
  const name = (id: number): string => best.get(id)?.[1] ?? ''
  const family = name(16) || name(1)
  if (!family) return null
  return {
    family,
    style: name(17) || name(2),
    full: name(4),
    version: name(5).replace(/^Version\s+/i, ''),
  }
}

/** Sizes the font preview shows its sample at, in px. */
export const SAMPLE_SIZES = [12, 16, 20, 24, 32, 48, 72] as const
