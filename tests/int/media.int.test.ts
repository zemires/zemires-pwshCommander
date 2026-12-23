// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the viewer’s media and bytes: extraction and decoding, EXIF, raw previews, icons, thumbnails, file heads, the hex view.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir } from './helpers'
import { dir, s, useBridgeSession } from './bridgeSession'
import * as ps from '../../src/renderer/src/lib/ps'

describe('PwshSession + bridge', () => {
  useBridgeSession()

  it('hands the media viewer plain files: zip entries extracted, TIFF decoded to PNG', async () => {
    const media = join(dir, 'media')
    mkdirSync(media)
    const tif = join(media, 'pic.tif')
    const script = `Add-Type -AssemblyName System.Drawing; $b = [Drawing.Bitmap]::new(3, 2); $b.Save(${q(tif)}, [Drawing.Imaging.ImageFormat]::Tiff); $b.Dispose()`
    expect((await s.request('run', { kind: 'typed', script }))?.success).toBe(true)
    expect((await s.request('media', { path: tif })).path).toBe(tif)

    const png = (await s.request('media', { path: tif, decode: true })).path
    expect(png).toMatch(/\.png$/)
    expect(readFileSync(png).subarray(1, 4).toString()).toBe('PNG')

    const zip = join(media, 'pics.zip')
    expect((await s.request('run', { kind: 'typed', script: ps.packCmd(q(tif), zip) }))?.success).toBe(true)
    const fromZip = await s.request('media', { path: join(zip, 'pic.tif'), decode: true })
    expect(readFileSync(fromZip.path).subarray(1, 4).toString()).toBe('PNG')
    await expect(s.request('media', { path: join(media, 'nope.png') })).rejects.toThrow(/Not a file/)

    // A format Windows cannot decode names the Store extension to install (#168). With the JPEG XL Image
    // Extension installed, this file (no JPEG XL) fails as a broken image instead.
    const jxl = join(media, 'photo.jxl')
    writeFileSync(jxl, Buffer.from('\xff\x0a not really jpeg xl', 'latin1'))
    const err = await s.request('media', { path: jxl, decode: true }).then(
      () => null,
      (e: Error) => e.message,
    )
    expect(err).not.toBeNull()
    if (err?.includes('no decoder')) expect(err).toMatch(/\.jxl images: install the JPEG XL Image Extension from the Microsoft Store/)
  }, 30000)

  // Camera raws (#166): the bridge hands over the largest embedded JPEG. Synthetic containers wrap tiny JPEGs
  // (System.Drawing's carry no EXIF orientation); real camera files are checked with scripts/raw-preview.ps1.
  it('reads a photo’s EXIF with the Fujifilm film simulation (imageInfo)', async () => {
    const photos = join(dir, 'exif')
    mkdirSync(photos)
    // Little-endian TIFF: IFD entries [tag, type, count, value or offset]; SHORT values in the entry's first bytes.
    type Entry = [number, number, number, number]
    const ifd = (entries: Entry[]): Buffer => {
      const b = Buffer.alloc(2 + entries.length * 12 + 4)
      b.writeUInt16LE(entries.length, 0)
      entries.forEach(([tag, type, count, value], i) => {
        const e = 2 + i * 12
        b.writeUInt16LE(tag, e)
        b.writeUInt16LE(type, e + 2)
        b.writeUInt32LE(count, e + 4)
        if (type === 3) b.writeUInt16LE(value, e + 8)
        else b.writeUInt32LE(value, e + 8)
      })
      return b
    }
    const rationals = (...v: number[]): Buffer => {
      const b = Buffer.alloc(v.length * 4)
      v.forEach((x, i) => b.writeUInt32LE(x, i * 4))
      return b
    }
    // Layout: header 8, IFD0 (4 entries) 8–62, Make 62, Model 71, Exif IFD 78–132, its rationals 132–148,
    // MakerNote 148–190, GPS IFD 190–244, its rationals 244–292.
    const make = Buffer.from('FUJIFILM\0')
    const model = Buffer.from('X-Pro3\0')
    const note = Buffer.concat([Buffer.from('FUJIFILM'), rationals(12), ifd([[0x1003, 3, 1, 0x500], [0x1401, 3, 1, 0x600]])])
    const file = Buffer.concat([
      Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]),
      ifd([[271, 2, 9, 62], [272, 2, 7, 71], [34665, 4, 1, 78], [34853, 4, 1, 190]]),
      make,
      model,
      ifd([[33434, 5, 1, 132], [33437, 5, 1, 140], [34855, 3, 1, 320], [37500, 7, note.length, 148]]),
      rationals(1, 250, 28, 10),
      note,
      ifd([[1, 2, 2, 0x4e], [2, 5, 3, 244], [3, 2, 2, 0x57], [4, 5, 3, 268]]),
      rationals(47, 1, 30, 1, 0, 1, 8, 1, 15, 1, 0, 1),
    ])
    expect(file.length).toBe(292)
    const path = join(photos, 'fuji.dng')
    writeFileSync(path, file)
    const info = await s.request('imageInfo', { path })
    expect(info).toMatchObject({ make: 'FUJIFILM', model: 'X-Pro3', exposure: [1, 250], fNumber: 2.8, iso: 320, filmMode: 0x600, saturation: 0x500 })
    expect(info.lat).toBeCloseTo(47.5)
    expect(info.lon).toBeCloseTo(-8.25)

    // A cut file keeps what was read; neither it nor a file that is no photo fails.
    writeFileSync(join(photos, 'cut.dng'), file.subarray(0, 140))
    expect(await s.request('imageInfo', { path: join(photos, 'cut.dng') })).toMatchObject({ make: 'FUJIFILM', exposure: [1, 250] })
    writeFileSync(join(photos, 'junk.jpg'), Buffer.from('not a photo at all'))
    // A file that is no photo has only the file's own facts.
    const junk = await s.request('imageInfo', { path: join(photos, 'junk.jpg') })
    expect(Object.keys(junk).sort()).toEqual(['fileSize', 'modified'])
    expect(junk.fileSize).toBe(18)
  })

  it('finds the embedded JPEG preview of camera raw files', async () => {
    const raws = join(dir, 'raws')
    mkdirSync(raws)
    const jpeg = async (w: number, h: number): Promise<Buffer> => {
      const file = join(raws, `${w}x${h}.jpg`)
      const script = `Add-Type -AssemblyName System.Drawing; $b = [Drawing.Bitmap]::new(${w}, ${h}); $b.Save(${q(file)}, [Drawing.Imaging.ImageFormat]::Jpeg); $b.Dispose()`
      expect((await s.request('run', { kind: 'typed', script }))?.success).toBe(true)
      return readFileSync(file)
    }
    const small = await jpeg(3, 2)
    const big = await jpeg(6, 4)

    // A TIFF: IFD entries [tag, type, count, value]; SHORT (3) values sit in the entry's first two bytes.
    type Entry = [number, number, number, number]
    const ifd = (entries: Entry[], next: number, be = false): Buffer => {
      const b = Buffer.alloc(2 + entries.length * 12 + 4)
      const u16 = (v: number, at: number): number => (be ? b.writeUInt16BE(v, at) : b.writeUInt16LE(v, at))
      const u32 = (v: number, at: number): number => (be ? b.writeUInt32BE(v, at) : b.writeUInt32LE(v, at))
      u16(entries.length, 0)
      entries.forEach(([tag, type, count, value], i) => {
        const e = 2 + i * 12
        u16(tag, e)
        u16(type, e + 2)
        u32(count, e + 4)
        if (type === 3) u16(value, e + 8)
        else u32(value, e + 8)
      })
      u32(next, 2 + entries.length * 12)
      return b
    }
    const header = (be = false): Buffer => Buffer.from(be ? [0x4d, 0x4d, 0, 42, 0, 0, 0, 8] : [0x49, 0x49, 42, 0, 8, 0, 0, 0])
    const ifdSize = (n: number): number => 2 + n * 12 + 4
    const preview = async (name: string, bytes: Buffer): Promise<{ path: string; width?: number; height?: number }> => {
      const path = join(raws, name)
      writeFileSync(path, bytes)
      return s.request('media', { path, raw: 'preview' })
    }

    // IFD0's JPEGInterchangeFormat (513/514), little- and big-endian.
    const at = 8 + ifdSize(2)
    let r = await preview('le.nef', Buffer.concat([header(), ifd([[513, 4, 1, at], [514, 4, 1, small.length]], 0), small]))
    expect(r).toMatchObject({ width: 3, height: 2 })
    expect(readFileSync(r.path).equals(small)).toBe(true)
    r = await preview('be.pef', Buffer.concat([header(true), ifd([[513, 4, 1, at], [514, 4, 1, small.length]], 0, true), small]))
    expect(r).toMatchObject({ width: 3, height: 2 })

    // The largest wins: a SubIFD's (330) bigger preview over IFD0's.
    const sub = 8 + ifdSize(3)
    const subData = sub + ifdSize(2)
    r = await preview(
      'sub.dng',
      Buffer.concat([
        header(),
        ifd([[513, 4, 1, subData + big.length], [514, 4, 1, small.length], [330, 4, 1, sub]], 0),
        ifd([[513, 4, 1, subData], [514, 4, 1, big.length]], 0),
        big,
        small,
      ]),
    )
    expect(r).toMatchObject({ width: 6, height: 4 })

    // IFD0's orientation (274) turns a preview that has none of its own.
    const at3 = 8 + ifdSize(3)
    r = await preview('turned.cr2', Buffer.concat([header(), ifd([[274, 3, 1, 6], [513, 4, 1, at3], [514, 4, 1, big.length]], 0), big]))
    expect(r).toMatchObject({ width: 4, height: 6 })

    // JPEG-compressed strips of raw sensor data (CFA) are not a preview, however large; a loop of IFDs ends.
    const at6 = 8 + ifdSize(6)
    r = await preview(
      'cfa.arw',
      Buffer.concat([
        header(),
        ifd([[259, 3, 1, 7], [262, 3, 1, 32803], [273, 4, 1, at6], [279, 4, 1, big.length], [513, 4, 1, at6 + big.length], [514, 4, 1, small.length]], 8),
        big,
        small,
      ]),
    )
    expect(r).toMatchObject({ width: 3, height: 2 })
    const at5 = 8 + ifdSize(5)
    // No preview left (and Windows cannot decode these): an error, not a hang.
    await expect(
      preview('loop.orf', Buffer.concat([header(), ifd([[259, 3, 1, 7], [262, 3, 1, 32803], [273, 4, 1, at5], [279, 4, 1, big.length], [330, 4, 1, 8]], 8), big])),
    ).rejects.toThrow()

    // Offsets past the end are refused, not read.
    await expect(preview('cut.nef', Buffer.concat([header(), ifd([[513, 4, 1, 4000], [514, 4, 1, small.length]], 0), small]))).rejects.toThrow()

    // Fujifilm RAF: a big-endian offset at 84 and length at 88.
    const raf = Buffer.alloc(100)
    raf.write('FUJIFILMCCD-RAW 0201', 0, 'latin1')
    raf.writeUInt32BE(100, 84)
    raf.writeUInt32BE(big.length, 88)
    r = await preview('x.raf', Buffer.concat([raf, big]))
    expect(r).toMatchObject({ width: 6, height: 4 })

    // Canon CR3: ftyp, then a uuid box holding 8 more bytes and the PRVW box (a few fields, then the JPEG).
    const box = (type: string, body: Buffer): Buffer => {
      const b = Buffer.alloc(8)
      b.writeUInt32BE(8 + body.length, 0)
      b.write(type, 4, 'latin1')
      return Buffer.concat([b, body])
    }
    const ftyp = box('ftyp', Buffer.from('crx \0\0\0\x01crx isom', 'latin1'))
    const prvw = box('PRVW', Buffer.concat([Buffer.alloc(16), big]))
    r = await preview('x.cr3', Buffer.concat([ftyp, box('uuid', Buffer.concat([Buffer.alloc(16, 0xea), Buffer.alloc(8), prvw]))]))
    expect(r).toMatchObject({ width: 6, height: 4 })

    // Canon CRW (CIFF): the heap holds the JPEG (tag 0x2007); its table's offset is in its last 4 bytes.
    const crwHeader = Buffer.alloc(26)
    crwHeader.write('II', 0, 'latin1')
    crwHeader.writeUInt32LE(26, 2)
    crwHeader.write('HEAPCCDR', 6, 'latin1')
    const table = Buffer.alloc(2 + 10 + 4)
    table.writeUInt16LE(1, 0)
    table.writeUInt16LE(0x2007, 2)
    table.writeUInt32LE(small.length, 4)
    table.writeUInt32LE(0, 8)
    table.writeUInt32LE(small.length, 12)
    r = await preview('x.crw', Buffer.concat([crwHeader, small, table]))
    expect(r).toMatchObject({ width: 3, height: 2 })
  }, 60000)

  it('extracts shell icons as PNG data URLs', async () => {
    const r = await s.request('icons', {
      items: [
        { key: 'dir', path: 'folder', kind: 'dir' },
        { key: '.txt', path: join(dir, 'a.txt'), kind: 'ext' },
        { key: 'pwsh', path: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe', kind: 'path' },
      ],
    })
    for (const k of ['dir', '.txt', 'pwsh']) expect(r[k]).toMatch(/^data:image\/png;base64,.{100,}/)
    expect(r.dir).not.toBe(r['.txt'])
  })

  it('makes gallery thumbnails and type icons, cached as PNGs (#163)', async () => {
    const pics = join(dir, 'thumbs')
    mkdirSync(pics, { recursive: true })
    cpSync(resolve(testsDir, '../resources/icon.png'), join(pics, 'mark.png'))
    writeFileSync(join(pics, 'note.txt'), 'text')
    const items = [
      { path: join(pics, 'mark.png'), kind: 'file' as const },
      { path: join(pics, 'note.txt'), kind: 'file' as const },
      { path: 'clip.mp4', kind: 'ext' as const },
      { path: 'folder', kind: 'dir' as const },
      { path: join(pics, 'gone.png'), kind: 'file' as const },
    ]
    const r = await s.request('thumbs', { items, size: 100 })
    expect(r.size).toBe(128)
    const [png, txt, ext, folder, gone] = r.thumbs
    for (const t of [png, txt, ext, folder]) {
      expect(t).toMatch(/\\pwshCommander\\thumbs\\[^\\]+\.png$/i)
      expect(readFileSync(t!).subarray(1, 4).toString()).toBe('PNG')
    }
    expect(png).not.toBe(txt) // the image's own thumbnail, not the type's icon
    expect(txt).toMatch(/\\icon-[^\\]+\.png$/)
    expect(gone).toBeNull()
    // The same file again comes from the cache; a changed one gets a new thumbnail.
    expect((await s.request('thumbs', { items: items.slice(0, 1), size: 100 })).thumbs[0]).toBe(png)
    const later = new Date(Date.now() + 60_000) // same bytes, a new time
    utimesSync(join(pics, 'mark.png'), later, later)
    expect((await s.request('thumbs', { items: items.slice(0, 1), size: 100 })).thumbs[0]).not.toBe(png)
    await expect(s.request('thumbs', { items: Array.from({ length: 65 }, () => items[3]), size: 64 })).rejects.toThrow(/64/)
  })

  it('keeps thumbnails the right way up (#163)', async () => {
    // A picture red above, blue below; its thumbnail must keep red on top (the shell's bitmaps are top-down).
    mkdirSync(join(dir, 'thumbs'), { recursive: true })
    const pic = join(dir, 'thumbs', 'updown.png')
    const pixel = (file: string, where: string): string =>
      execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Drawing; $b = [System.Drawing.Bitmap]::new(${q(file)}); $c = $b.GetPixel([int]($b.Width / 2), [int](${where})); $b.Dispose(); "$($c.R),$($c.G),$($c.B)"`], { encoding: 'utf8' }).trim()
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Drawing; $b = [System.Drawing.Bitmap]::new(200, 200); $g = [System.Drawing.Graphics]::FromImage($b); $g.FillRectangle([System.Drawing.Brushes]::Red, 0, 0, 200, 100); $g.FillRectangle([System.Drawing.Brushes]::Blue, 0, 100, 200, 100); $g.Dispose(); $b.Save(${q(pic)}); $b.Dispose()`])
    const [thumb] = (await s.request('thumbs', { items: [{ path: pic, kind: 'file' }], size: 128 })).thumbs
    expect(thumb).toBeTruthy()
    expect(pixel(thumb!, '$b.Height / 4')).toBe('255,0,0')
    expect(pixel(thumb!, '$b.Height * 3 / 4')).toBe('0,0,255')
  })

  it('reads a file head for the viewer', async () => {
    const h = await s.request('read', { path: join(dir, 'a.txt') })
    expect(h.text).toBe('hello')
    expect(h.binary).toBe(false)
  })

  it('reads UTF-16 and UTF-32 text for the viewer, with and without a byte order mark', async () => {
    const file = join(dir, 'unicode.txt')
    const read = async (bytes: Buffer, max?: number) => {
      writeFileSync(file, bytes)
      return s.request('read', { path: file, max })
    }
    const text = 'Grüezi, κόσμε\r\n一二三 世界 😀 ok\r\n'
    const le = (t: string): Buffer => Buffer.from(t, 'utf16le')
    const be = (t: string): Buffer => le(t).swap16()
    const utf32 = Buffer.concat(Array.from(`\uFEFF${text}`, (c) => {
      const b = Buffer.alloc(4)
      b.writeUInt32LE(c.codePointAt(0)!)
      return b
    }))
    const utf32be = Buffer.from(utf32).swap32()
    for (const bytes of [Buffer.from(text), Buffer.from(`\uFEFF${text}`), le(`\uFEFF${text}`), be(`\uFEFF${text}`), le(text), be(text), utf32, utf32be])
      expect(await read(bytes)).toMatchObject({ binary: false, truncated: false, text })

    // The cut goes through a character: it is left out.
    expect(await read(le('\uFEFFab😀'), 8)).toMatchObject({ truncated: true, text: 'ab' })
    expect(await read(le('abcd'), 5)).toMatchObject({ truncated: true, text: 'ab' })
    expect(await read(Buffer.from('ab€'), 4)).toMatchObject({ truncated: true, text: 'ab' })
    // Longer than the part that is looked at, a surrogate pair across its end.
    const long = `${'x'.repeat(3999)}😀${'y'.repeat(5000)}`
    expect((await read(le(long))).text).toBe(long)

    // Binary stays binary: small numbers, zeros, an odd length, half a surrogate pair, a program.
    for (const bytes of [Buffer.from([1, 0, 2, 0, 65, 0]), Buffer.alloc(64), Buffer.from('a\0b'), le('ab\uD800cd'), readFileSync(process.execPath).subarray(0, 20_000)])
      expect(await read(bytes)).toMatchObject({ binary: true, text: null })
  })

  it('reads bytes at an offset for the hex view, on disk and in a zip (#164)', async () => {
    const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) & 0xff))
    const bin = join(dir, 'hex.bin')
    writeFileSync(bin, bytes)
    const at = (r: { data: string }): Buffer => Buffer.from(r.data, 'base64')
    const r = await s.request('readRange', { path: bin, offset: 70_000, length: 16 })
    expect(r).toMatchObject({ path: bin, size: 200_000, offset: 70_000 })
    expect(at(r)).toEqual(bytes.subarray(70_000, 70_016))
    // At the end: what is there; past it: nothing.
    expect(at(await s.request('readRange', { path: bin, offset: 199_990, length: 100 }))).toEqual(bytes.subarray(199_990))
    expect((await s.request('readRange', { path: bin, offset: 300_000, length: 10 })).data).toBe('')
    await expect(s.request('readRange', { path: bin, offset: 0, length: 262_145 })).rejects.toThrow(/length/)
    await expect(s.request('readRange', { path: bin, offset: -1, length: 1 })).rejects.toThrow(/offset/)
    await expect(s.request('readRange', { path: join(dir, 'nope.bin'), offset: 0, length: 1 })).rejects.toThrow(/Not a file/)
    // A deflated zip entry: forward (the open entry continues), then back (opened again), then to its end.
    const zip = join(dir, 'hex.zip')
    expect((await s.request('run', { kind: 'typed', script: `Compress-Archive -LiteralPath ${q(bin)} -DestinationPath ${q(zip)}` }))?.success).toBe(true)
    const entry = join(zip, 'hex.bin')
    for (const offset of [0, 150_000, 65_536, 199_999]) {
      const e = await s.request('readRange', { path: entry, offset, length: 64 })
      expect(e).toMatchObject({ path: entry, size: 200_000, offset })
      expect(at(e)).toEqual(bytes.subarray(offset, offset + 64))
    }
  }, 30000)

  it('finds bytes and text for the hex view across windows, backwards, in a zip, and stops in time (#165)', async () => {
    // 3 MiB of zeros with markers: one across the first 1 MiB window's edge, text in Windows-1252 and UTF-16LE.
    const MiB = 1 << 20
    const bytes = Buffer.alloc(3 * MiB)
    const marker = Buffer.from([0xde, 0xad, 0xbe, 0xef])
    marker.copy(bytes, MiB - 2)
    marker.copy(bytes, 2 * MiB + 5)
    Buffer.from('Ünïcode', 'latin1').copy(bytes, 100)
    Buffer.from('ÜNÏCODE', 'utf16le').copy(bytes, 3 * MiB - 50)
    const bin = join(dir, 'find.bin')
    writeFileSync(bin, bytes)
    const b64 = (b: Buffer): string => b.toString('base64')
    const find = (path: string, patterns: Buffer[], from: number, more: { back?: boolean; ignoreCase?: boolean; budgetMs?: number } = {}) =>
      s.request('findBytes', { path, patterns: patterns.map(b64), from, ...more })
    expect(await find(bin, [marker], 0)).toMatchObject({ path: bin, size: 3 * MiB, offset: MiB - 2, index: 0, stopped: false })
    expect((await find(bin, [marker], MiB - 1)).offset).toBe(2 * MiB + 5)
    expect((await find(bin, [marker], 2 * MiB + 6)).offset).toBeNull()
    // Backwards: the last match starting before `from`.
    expect((await find(bin, [marker], 3 * MiB, { back: true })).offset).toBe(2 * MiB + 5)
    expect((await find(bin, [marker], 2 * MiB + 5, { back: true })).offset).toBe(MiB - 2)
    expect((await find(bin, [marker], MiB - 2, { back: true })).offset).toBeNull()
    // Text, any case, either encoding: the nearest match and which pattern it was.
    const text = [Buffer.from('ünïcode', 'latin1'), Buffer.from('ünïcode', 'utf16le')]
    expect(await find(bin, text, 0, { ignoreCase: true })).toMatchObject({ offset: 100, index: 0 })
    expect(await find(bin, text, 101, { ignoreCase: true })).toMatchObject({ offset: 3 * MiB - 50, index: 1 })
    expect((await find(bin, text, 101)).offset).toBeNull()
    // Out of time: no answer, and where a search on would start.
    const stopped = await find(bin, [Buffer.from('nowhere')], 0, { budgetMs: 0 })
    expect(stopped).toMatchObject({ offset: null, stopped: true })
    expect(stopped.reached).toBeGreaterThan(0)
    expect(stopped.reached).toBeLessThan(3 * MiB)
    const back = await find(bin, [Buffer.from('nowhere')], 3 * MiB, { back: true, budgetMs: 0 })
    expect(back).toMatchObject({ offset: null, stopped: true })
    expect(back.reached).toBeGreaterThan(0)
    await expect(find(bin, [], 0)).rejects.toThrow(/patterns/)
    await expect(find(bin, [Buffer.alloc(257)], 0)).rejects.toThrow(/patterns/)
    // A zip entry (its stream cannot seek): forward, and backward by reading up to `from`.
    const zip = join(dir, 'find.zip')
    expect((await s.request('run', { kind: 'typed', script: `Compress-Archive -LiteralPath ${q(bin)} -DestinationPath ${q(zip)}` }))?.success).toBe(true)
    const entry = join(zip, 'find.bin')
    expect((await find(entry, [marker], MiB)).offset).toBe(2 * MiB + 5)
    expect((await find(entry, [marker], 3 * MiB, { back: true })).offset).toBe(2 * MiB + 5)
    expect((await find(entry, [marker], 2 * MiB, { back: true })).offset).toBe(MiB - 2)
  }, 60000)
})
