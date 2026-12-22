// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Archives for the integration tests, written byte by byte so entry names, links and flags can be anything (Zip Slip
// names, duplicates, a password flag), plus a few made once with Windows' tar.exe, which we cannot write ourselves.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { crc32, gzipSync } from 'node:zlib'

export interface FixtureEntry {
  name: string
  /** Content; a folder has none. */
  text?: string
  type?: 'file' | 'dir' | 'hardlink' | 'symlink'
  /** Target of a link. */
  link?: string
  mode?: number
  uid?: number
  /** RAR 4 only: the header's password flag. */
  encrypted?: boolean
}

/** 2024-05-06 07:08:10 UTC, in seconds. */
export const FIXTURE_TIME = Date.UTC(2024, 4, 6, 7, 8, 10) / 1000

/** The tree every format's fixture holds. */
export const TREE: FixtureEntry[] = [
  { name: 'src/', type: 'dir' },
  { name: 'src/a.txt', text: 'alpha' },
  { name: 'src/sub/', type: 'dir' },
  { name: 'src/sub/b.txt', text: 'beta' },
]

export function save(file: string, data: Buffer): string {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
  return file
}

export function tarBytes(entries: FixtureEntry[]): Buffer {
  const parts: Buffer[] = []
  for (const e of entries) {
    const data = Buffer.from(e.text ?? '')
    const h = Buffer.alloc(512)
    const oct = (n: number, at: number, len: number): void => void h.write(n.toString(8).padStart(len - 1, '0') + '\0', at, 'latin1')
    h.write(e.name, 0, 100, 'utf8')
    oct(e.mode ?? 0o644, 100, 8)
    oct(e.uid ?? 0, 108, 8)
    oct(0, 116, 8)
    oct(data.length, 124, 12)
    oct(FIXTURE_TIME, 136, 12)
    h.write('        ', 148, 'latin1')
    h.write({ file: '0', hardlink: '1', symlink: '2', dir: '5' }[e.type ?? 'file'], 156, 'latin1')
    if (e.link) h.write(e.link, 157, 100, 'utf8')
    h.write('ustar\0' + '00', 257, 'latin1')
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)])
}

export const writeTar = (file: string, entries: FixtureEntry[]): string => save(file, tarBytes(entries))
export const writeTarGz = (file: string, entries: FixtureEntry[]): string => save(file, gzipSync(tarBytes(entries)))

export interface TarEntryRead {
  name: string
  type: string
  mode: number
  uid: number
  link: string
  text: string
}

/** The entries of a tar as its headers say (names from pax headers where present). */
export function readTar(b: Buffer): TarEntryRead[] {
  const out: TarEntryRead[] = []
  let pax: Record<string, string> = {}
  for (let at = 0; at + 512 <= b.length && b[at] !== 0; ) {
    const str = (o: number, n: number): string => b.subarray(at + o, at + o + n).toString('utf8').split('\0')[0]
    const oct = (o: number, n: number): number => parseInt(str(o, n).trim() || '0', 8)
    const size = oct(124, 12)
    const data = b.subarray(at + 512, at + 512 + size).toString('utf8')
    const type = str(156, 1) || '0'
    if (type === 'x') pax = Object.fromEntries(data.split('\n').filter(Boolean).map((l) => l.slice(l.indexOf(' ') + 1).split(/=(.*)/s)))
    else {
      const prefix = str(257, 5) === 'ustar' ? str(345, 155) : ''
      out.push({ name: pax.path ?? (prefix ? `${prefix}/` : '') + str(0, 100), type, mode: oct(100, 8), uid: oct(108, 8), link: pax.linkpath ?? str(157, 100), text: data })
      pax = {}
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  return out
}

const u16 = (n: number): Buffer => Buffer.from([n & 255, (n >>> 8) & 255])
const u32 = (n: number): Buffer => Buffer.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255])

/** A RAR 4 archive with stored (uncompressed) entries. */
export function writeRar4(file: string, entries: FixtureEntry[]): string {
  const head = (body: Buffer): Buffer => Buffer.concat([u16(crc32(body) & 0xffff), body])
  const parts = [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 7, 0]), head(Buffer.concat([Buffer.from([0x73]), u16(0), u16(13), Buffer.alloc(6)]))]
  for (const e of entries) {
    const dir = e.type === 'dir'
    const data = Buffer.from(e.text ?? '')
    const name = Buffer.from(e.name.replace(/\/$/, '').replaceAll('/', '\\'))
    const flags = 0x8000 | (dir ? 0xe0 : 0) | (e.encrypted ? 4 : 0)
    parts.push(
      head(
        Buffer.concat([
          Buffer.from([0x74]), u16(flags), u16(32 + name.length), u32(data.length), u32(data.length), Buffer.from([2]),
          u32(crc32(data)), u32(0x58a63905), Buffer.from([20, 0x30]), u16(name.length), u32(dir ? 0x10 : 0x20), name,
        ]),
      ),
      data,
    )
  }
  return save(file, Buffer.concat([...parts, head(Buffer.concat([Buffer.from([0x7b]), u16(0x4000), u16(7)]))]))
}

/** A RAR 5 archive with stored entries (names and contents under 128 bytes). */
export function writeRar5(file: string, entries: FixtureEntry[]): string {
  const head = (body: Buffer): Buffer => {
    const sized = Buffer.concat([Buffer.from([body.length]), body])
    return Buffer.concat([u32(crc32(sized)), sized])
  }
  const parts = [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 7, 1, 0]), head(Buffer.from([1, 0, 0]))]
  for (const e of entries) {
    const dir = e.type === 'dir'
    const data = Buffer.from(e.text ?? '')
    const name = Buffer.from(e.name.replace(/\/$/, ''))
    // type 2 (file), header flags 2 (data area), data size, file flags (1 folder, 2 time, 4 CRC), size, attributes,
    // time, CRC, compression 0 (stored), host 0 (Windows), name.
    parts.push(
      head(
        Buffer.concat([
          Buffer.from([2, 2, data.length, (dir ? 1 : 0) | 2 | 4, data.length, dir ? 0x10 : 0x20]),
          u32(FIXTURE_TIME), u32(crc32(data)), Buffer.from([0, 0, name.length]), name,
        ]),
      ),
      data,
    )
  }
  return save(file, Buffer.concat([...parts, head(Buffer.from([5, 0, 0]))]))
}

// TREE, made with bsdtar 3.8.9 (tar.exe -cJf / -cjf / --zstd / --format=7zip, the last one solid).
export const TAR_XZ = Buffer.from(
  '/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4A//AItdADmciIYQ5JSzSrhRRSqbYa/cLpcZdHk+ej165D1Oc0WBKgPAbIQLn3RkzdEhvRyDXIlgtCcoZB0pohL6xFlefVmBzVifNcVybF7SsmIricR1cYRCYwXid3/jtMQJtEQRTpprKIqg44vVZ+dIjhvKQZZsv1805gnhaBhP8K+LC/J5+UP+bxPzfzFv+AAAAEuvHIBt6OPUAAGnAYAgAADgLDgvscRn+wIAAAAABFla',
  'base64',
)
export const TAR_BZ2 = Buffer.from(
  'QlpoOTFBWSZTWT5ykvUAAMxbkNGAQAH/hAjEekReQAQAAEgwALgMMEwJgIaMmmBhgmBMBDRk0wCqIlPaU9Gg1NMaRkxqWPDBRkwNeiYWIJkjdv44eDAL4IqQ2jNeoLmZwZY3NN09ky2G1yoQvJEJPskjn000tZJLAmkomWcyTFStSvI+oV6/BepSq+hwONy5daKEpjIj90090Kelexz89fMno2W1n5MWrWx7S1N7Ej/F3JFOFCQPnKS9QA==',
  'base64',
)
export const TAR_ZST = Buffer.from(
  'KLUv/QRYvQQAYgYTFpAlLgZAl63qEDLc3WpZkkaS8tXdWTsqcEgWJEectWOetQKlNQLCwHw2VMt/Zv6mCmowAqXd3pJRu6ycKT5+gKGPiUnwtlPV3wRKGxkA/nMVyBcwq2MMqAS6A07AA/Okz4A6GDCfQA/Mk1XmKgBqK9VgQC0DBKIrGTwWXA5MSAIKYLMA2ksgnQCkBgKsIADX4QloAXxHJAE=',
  'base64',
)
export const SOLID_7Z = Buffer.from(
  'N3q8ryccAANGoL5/owAAAAAAAAAiAAAAAAAAADmnjugAMJsKZySQyTQ8z2XAef/+jUAAAACBMweuD88n8IwHyEOAg4Fb/6x2z3g/DmUGFTAWMnJUP02ZgRlT05tSoYKM/39Q7qU8itd4mEBL+4VEImfAwMy/5to9A7lw6GCZfQA8nbTd1YaJfJZXST/w+PtB2jFFvgn801KhTknuOw+8+zkaObC8aQKkyUoc/b2d/L3dR22g3pLFuoivI313cP/fGIAAFwYTAQmAkAAHCwEAASMDAQEFXQAAgAAMgP0KAZfS4eUAAA==',
  'base64',
)

/** Every archive with folders inside, by its extension: writes TREE to <base><ext>. Zip is in archive.int.test.ts. */
export const TREE_FORMATS: { ext: string; kind: string; write: boolean; make: (file: string) => string }[] = [
  { ext: '.tar', kind: 'tar', write: true, make: (f) => writeTar(f, TREE) },
  { ext: '.tar.gz', kind: 'tar.gz', write: true, make: (f) => writeTarGz(f, TREE) },
  { ext: '.tgz', kind: 'tar.gz', write: true, make: (f) => writeTarGz(f, TREE) },
  { ext: '.tar.bz2', kind: 'tar.bz2', write: true, make: (f) => save(f, TAR_BZ2) },
  { ext: '.tar.zst', kind: 'tar.zst', write: true, make: (f) => save(f, TAR_ZST) },
  { ext: '.tar.xz', kind: 'tar.xz', write: false, make: (f) => save(f, TAR_XZ) },
  { ext: '.7z', kind: '7z', write: false, make: (f) => save(f, SOLID_7Z) },
  { ext: '.rar', kind: 'rar', write: false, make: (f) => writeRar4(f, TREE) },
  { ext: '.v5.rar', kind: 'rar', write: false, make: (f) => writeRar5(f, TREE) },
]
