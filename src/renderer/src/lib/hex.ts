// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The F3 viewer's hex mode (#164): rows of 16 bytes, offsets, the values at the cursor, and the cache of blocks
// read from the bridge (readRange). Pure apart from the cache's requests, so it is tested without a DOM.

/** Bytes per row. */
export const ROW = 16
/** The bytes one request reads; the cache keeps blocks of this size. */
export const BLOCK = 64 * 1024
/** What one readRange returns at most (RangeRead.MaxLength in the bridge, RANGE_MAX in src-tauri/src/viewer.rs). */
export const RANGE_MAX = 256 * 1024
/** Blocks kept (4 MiB). */
export const CACHE_BLOCKS = 64
/** Requests running at once. */
export const IN_FLIGHT = 2

/**
 * Whether a viewed path has bytes the bridge can read at an offset: files on disk, zip entries and content stores
 * (Az:, S3:, Drop:…). A plugin drive's item (-Read) or another provider's item has only text.
 */
export function hasBytes(provider: string | undefined, content: boolean | undefined): boolean {
  return content === true || provider === 'FileSystem' || provider === 'Archive'
}

/** Height of a row in px (the hex view's line height in app.css). */
export const ROW_PX = 20
/**
 * The tallest the scrolled area gets: Chromium stops at about 33 million px, and a 4 GiB file has 268 million rows.
 * Beyond it the scrollbar is scaled: its position is a share of the file, and rows no longer move by pixels.
 */
export const MAX_SCROLL_PX = 8_000_000

/** The scrolled area's height for `rows` rows. */
export function scrollHeight(rows: number, rowPx = ROW_PX): number {
  return Math.min(rows * rowPx, MAX_SCROLL_PX)
}

/**
 * The first row shown at `scrollTop` in a view `viewPx` high, and how far it is scrolled up (px). `rowPx`: the
 * row height (ROW_PX at 100%, more when zoomed in).
 */
export function firstRowAt(scrollTop: number, rows: number, viewPx: number, rowPx = ROW_PX): { first: number; shift: number } {
  if (rows * rowPx <= MAX_SCROLL_PX) {
    const top = Math.max(0, scrollTop)
    return { first: Math.min(Math.floor(top / rowPx), Math.max(0, rows - 1)), shift: top % rowPx }
  }
  const maxScroll = MAX_SCROLL_PX - viewPx
  const maxFirst = Math.max(0, rows - Math.floor(viewPx / rowPx))
  const share = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0
  return { first: Math.round(share * maxFirst), shift: 0 }
}

/** The scrollTop that shows `first` as the top row (the inverse of firstRowAt). */
export function scrollTopFor(first: number, rows: number, viewPx: number, rowPx = ROW_PX): number {
  if (rows * rowPx <= MAX_SCROLL_PX) return first * rowPx
  const maxScroll = MAX_SCROLL_PX - viewPx
  const maxFirst = Math.max(1, rows - Math.floor(viewPx / rowPx))
  return Math.round((Math.min(first, maxFirst) / maxFirst) * maxScroll)
}

/** Rows a file of `size` bytes takes (an empty file still has one, empty). */
export function rowCount(size: number): number {
  return Math.max(1, Math.ceil(size / ROW))
}

/** Hex digits of the offset column: 8, or 16 for files past 4 GiB. */
export function offsetDigits(size: number): number {
  return size > 0xffffffff ? 16 : 8
}

/** An offset as fixed-width upper-case hex. */
export function hexOffset(n: number, digits: number): string {
  return n.toString(16).toUpperCase().padStart(digits, '0')
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'))

/** A byte as two hex digits. */
export function byteHex(b: number): string {
  return HEX[b]
}

// Windows-1252's 0x80–0x9F (undefined ones are shown as '.').
const CP1252 = '€.‚ƒ„…†‡ˆ‰Š‹Œ.Ž..‘’“”•–—˜™š›œ.žŸ'

/** A byte in the character column: Windows-1252, control and invisible characters as '.'. */
export function byteChar(b: number): string {
  if (b < 0x20 || b === 0x7f || b === 0xad) return '.'
  if (b < 0x80) return String.fromCharCode(b)
  if (b < 0xa0) return CP1252[b - 0x80]
  return b === 0xa0 ? ' ' : String.fromCharCode(b)
}

/**
 * Bytes as text for the viewer's text mode on a binary file: Windows-1252, tab and line ends kept, other control
 * characters (NUL…) as '·'.
 */
export function bytesText(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += b === 9 || b === 10 || b === 13 ? String.fromCharCode(b) : b < 0x20 || b === 0x7f ? '·' : byteChar(b)
  return s
}

/** Bytes as hex pairs separated by spaces (the hex view's Ctrl+C). */
export function hexString(bytes: Uint8Array): string {
  return Array.from(bytes, byteHex).join(' ')
}

/** Bytes as their characters (Ctrl+Shift+C). */
export function charString(bytes: Uint8Array): string {
  return Array.from(bytes, byteChar).join('')
}

/** base64 (the bridge's reply) to bytes. */
export function fromBase64(data: string): Uint8Array {
  const s = atob(data)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

/** Bytes to base64 (the findBytes op's patterns). */
export function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

/** The longest pattern the bridge takes (ByteFind.MaxPattern). */
export const PATTERN_MAX = 256

/** Text as Windows-1252, or null when a character has no byte there. */
export function encode1252(text: string): Uint8Array | null {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80 || (c >= 0xa0 && c <= 0xff)) out[i] = c
    else {
      const at = CP1252.indexOf(text[i])
      if (at < 0) return null
      out[i] = 0x80 + at
    }
  }
  return out
}

/** Text as UTF-16LE. */
export function encodeUtf16(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2)
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    out[2 * i] = c & 0xff
    out[2 * i + 1] = c >> 8
  }
  return out
}

/** What the hex view looks for: byte patterns (any of them matches), and whether case is ignored. */
export interface HexQuery {
  patterns: Uint8Array[]
  ignoreCase: boolean
  /** How it was read, for the find box's hint: 'hex' bytes or 'text'. */
  kind: 'hex' | 'text'
}

/**
 * The hex view's find box (#165): hex pairs (`4D 5A`, `4d5a`, `0x4D 0x5A`) are bytes; anything else is text, found
 * case-insensitively as Windows-1252 and as UTF-16LE. Text in double quotes is always text (`"cafe"`). Null: nothing
 * to find, or a pattern longer than the bridge takes (`error` says why).
 */
export function parseHexQuery(input: string): HexQuery | { error: string } | null {
  if (input.trim() === '') return null
  const quoted = /^"(.+)"$/s.exec(input.trim())
  if (!quoted) {
    const digits = input.replace(/0x/gi, '').replace(/[\s,]/g, '')
    if (/^(?:[0-9a-f]{2})+$/i.test(digits) && /^[\s,]*(?:(?:0x)?[0-9a-f]{2}[\s,]*)+$/i.test(input)) {
      const bytes = Uint8Array.from(digits.match(/../g)!, (h) => parseInt(h, 16))
      if (bytes.length > PATTERN_MAX) return { error: `At most ${PATTERN_MAX} bytes` }
      return { patterns: [bytes], ignoreCase: false, kind: 'hex' }
    }
  }
  const text = quoted ? quoted[1] : input
  const utf16 = encodeUtf16(text)
  const ansi = encode1252(text)
  const patterns = [ansi, utf16].filter((p): p is Uint8Array => p !== null && p.length <= PATTERN_MAX)
  if (patterns.length === 0) return { error: `At most ${PATTERN_MAX / 2} characters` }
  return { patterns, ignoreCase: true, kind: 'text' }
}

/**
 * "Go to" (Ctrl+G): `0x1F00` / `1F00h` (hex), `7936` (decimal), `+100` / `-0x10` (from the cursor), `50%` (of the
 * file). The result is clamped into the file; null when the text is none of these.
 */
export function parseOffset(input: string, cursor: number, size: number): number | null {
  const t = input.trim().replace(/[\s_]/g, '')
  const m = /^([+-]?)(?:0x([0-9a-f]+)|([0-9a-f]+)h|(\d+(?:\.\d+)?)%|(\d+))$/i.exec(t)
  if (!m) return null
  const [, sign, hex0x, hexH, percent, dec] = m
  if (percent !== undefined && sign) return null
  const value = percent !== undefined ? Math.floor((size * Number(percent)) / 100) : parseInt(hex0x ?? hexH ?? dec, hex0x ?? hexH ? 16 : 10)
  if (!Number.isFinite(value)) return null
  const to = sign === '+' ? cursor + value : sign === '-' ? cursor - value : value
  return clampOffset(to, size)
}

/** An offset inside a file of `size` bytes (0 for an empty one). */
export function clampOffset(n: number, size: number): number {
  return Math.max(0, Math.min(n, size - 1, Number.MAX_SAFE_INTEGER))
}

export type HexMove = 'left' | 'right' | 'up' | 'down' | 'pageUp' | 'pageDown' | 'home' | 'end' | 'start' | 'finish'

/** The cursor after a key: a byte, a row, a page of `page` rows, the row's ends or the file's. */
export function moveCursor(cursor: number, move: HexMove, page: number, size: number): number {
  const rowStart = cursor - (cursor % ROW)
  const to: Record<HexMove, number> = {
    left: cursor - 1,
    right: cursor + 1,
    up: cursor - ROW,
    down: cursor + ROW,
    pageUp: cursor - ROW * page,
    pageDown: cursor + ROW * page,
    home: rowStart,
    end: rowStart + ROW - 1,
    start: 0,
    finish: size - 1,
  }
  let n = to[move]
  // Up or down past an end goes to that end's row, in the same column where the row has it.
  if ((move === 'up' || move === 'pageUp') && n < 0) n = cursor % ROW
  if ((move === 'down' || move === 'pageDown') && n > size - 1) {
    const lastRow = size - 1 - ((size - 1) % ROW)
    n = Math.min(lastRow + (cursor % ROW), size - 1)
    if (n < cursor) n = cursor
  }
  return clampOffset(n, size)
}

/** One line of the status bar's values: a label and the value at the cursor (null: not enough bytes left). */
export interface HexValue {
  label: string
  value: string | null
}

/** The values the bytes at the cursor (`bytes`, up to 4 of them) read as: 8, 16 and 32 bits, signed and not. */
export function valuesAt(bytes: Uint8Array): HexValue[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const n = bytes.length
  const both = (f: (le: boolean) => number): string => `${f(true)} · BE ${f(false)}`
  return [
    { label: 'u8', value: n >= 1 ? String(v.getUint8(0)) : null },
    { label: 'i8', value: n >= 1 ? String(v.getInt8(0)) : null },
    { label: 'u16', value: n >= 2 ? both((le) => v.getUint16(0, le)) : null },
    { label: 'i16', value: n >= 2 ? both((le) => v.getInt16(0, le)) : null },
    { label: 'u32', value: n >= 4 ? both((le) => v.getUint32(0, le)) : null },
    { label: 'i32', value: n >= 4 ? both((le) => v.getInt32(0, le)) : null },
  ]
}

/** The bridge's readRange, as the hex view reaches it. */
export type FetchRange = (offset: number, length: number) => Promise<{ size: number; offset: number; bytes: Uint8Array }>

/** The size to begin with: a file whose size is not known (-1) counts as one byte, so its first block is read, which says it. */
export const startSize = (size: number): number => (size < 0 ? 1 : size)

/**
 * Blocks of the viewed file, read on demand: `want` names the blocks in view (newest call first), at most
 * IN_FLIGHT requests run, CACHE_BLOCKS stay (least recently used goes). `changed` runs when a block arrives, a
 * read fails, or the file's size turns out different from the one assumed.
 */
export class BlockCache {
  private blocks = new Map<number, Uint8Array>()
  private running = new Set<number>()
  private queue: number[] = []
  private failed = new Map<number, string>()
  private disposed = false

  constructor(
    private fetch: FetchRange,
    private changed: () => void,
    public size: number,
  ) {}

  /** The block holding `offset`, if it is here. */
  block(index: number): Uint8Array | undefined {
    const b = this.blocks.get(index)
    if (b) {
      // Most recently used last.
      this.blocks.delete(index)
      this.blocks.set(index, b)
    }
    return b
  }

  /** The byte at `offset`, or undefined while its block is not here. */
  byte(offset: number): number | undefined {
    if (offset < 0 || offset >= this.size) return undefined
    const b = this.blocks.get(Math.floor(offset / BLOCK))
    return b?.[offset % BLOCK]
  }

  /** Bytes from `offset` (as many of `length` as are here, stopping at the first missing one). */
  bytes(offset: number, length: number): Uint8Array {
    const out: number[] = []
    for (let i = offset; i < offset + length; i++) {
      const b = this.byte(i)
      if (b === undefined) break
      out.push(b)
    }
    return Uint8Array.from(out)
  }

  /** Why the block holding `offset` could not be read. */
  error(offset: number): string | undefined {
    return this.failed.get(Math.floor(offset / BLOCK))
  }

  /** Asks for the blocks of the bytes from `from` to `to` (exclusive); these go before any asked for earlier. */
  want(from: number, to: number): void {
    if (this.disposed) return
    const first = Math.floor(Math.max(0, from) / BLOCK)
    const last = Math.floor((Math.min(to, this.size) - 1) / BLOCK)
    const fresh: number[] = []
    for (let i = first; i <= last; i++) {
      if (!this.blocks.has(i) && !this.running.has(i) && !this.failed.has(i)) fresh.push(i)
    }
    this.queue = [...fresh, ...this.queue.filter((i) => !fresh.includes(i))]
    this.pump()
  }

  /** Stops reading: replies that come later are dropped. */
  dispose(): void {
    this.disposed = true
    this.queue = []
  }

  private pump(): void {
    while (this.running.size < IN_FLIGHT && this.queue.length) {
      const index = this.queue.shift()!
      if (this.blocks.has(index) || this.running.has(index)) continue
      this.running.add(index)
      this.fetch(index * BLOCK, BLOCK).then(
        (r) => {
          if (this.disposed) return
          this.running.delete(index)
          this.blocks.set(index, r.bytes)
          while (this.blocks.size > CACHE_BLOCKS) this.blocks.delete(this.blocks.keys().next().value!)
          if (r.size !== this.size) this.size = r.size
          this.changed()
          this.pump()
        },
        (err: Error) => {
          if (this.disposed) return
          this.running.delete(index)
          this.failed.set(index, err.message)
          this.changed()
          this.pump()
        },
      )
    }
  }
}
