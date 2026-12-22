// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): archives other than zip (7z, RAR, the tar family, single compressed files):
// which files are archives, listing, viewing and unpacking. Writing them: archive-write.int.test.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { FIXTURE_TIME, type FixtureEntry, save, SOLID_7Z, TAR_XZ, TREE, TREE_FORMATS, writeRar4, writeRar5, writeTar, writeTarGz } from './archiveFixtures'
import { dir, s, useBridgeSession } from './bridgeSession'
import { ARCHIVE_EXTENSIONS, PACK_FORMATS } from '../../src/shared/archives'
import { q } from '../../src/renderer/src/lib/ps'
import * as ps from '../../src/renderer/src/lib/ps'

const typed = (script: string) => s.request('run', { kind: 'typed', script })

/** Runs a PowerShell expression in the session and returns its output lines. */
async function lines(expr: string): Promise<string[]> {
  const file = join(dir, 'lines.txt')
  await typed(`${expr} | Set-Content -LiteralPath ${q(file)}`)
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
}

describe('PwshSession + bridge', () => {
  useBridgeSession()

  describe('archive formats', () => {
    it('knows the archive extensions, longer ones first', async () => {
      const exts = await lines('[PwshCommander.Bridge.ArchiveFormats]::Extensions')
      expect(exts).toEqual([...ARCHIVE_EXTENSIONS])
      expect(exts).toHaveLength(17)
      expect(exts.indexOf('.tar.gz')).toBeLessThan(exts.indexOf('.gz'))
    })

    it('offers the formats that can be created in the pack dialog', async () => {
      const made = await lines(
        `[PwshCommander.Bridge.ArchiveFormats].GetField('All', [Reflection.BindingFlags]'NonPublic, Static').GetValue($null) | Where-Object CanCreate | ForEach-Object { "$($_.Extensions[0]) $($_.SingleFile)" }`,
      )
      expect(PACK_FORMATS.map((f) => `${f.ext} ${f.single ? 'True' : 'False'}`).sort()).toEqual(made.sort())
    })

    it('takes a folder named like an archive for a folder', async () => {
      mkdirSync(join(dir, 'folder.7z', 'in'), { recursive: true })
      writeFileSync(join(dir, 'folder.7z', 'in', 'x.txt'), 'x')
      expect(await s.request('list', { path: join(dir, 'folder.7z', 'in') })).toMatchObject({ provider: 'FileSystem' })
    })

    const names = async (path: string): Promise<string[]> =>
      (await s.request('list', { path })).items.map((i) => `${i.n}${i.d ? '/' : ''}`).sort()

    it('does not load SharpCompress before a format needs it', async () => {
      expect(await lines(`@([AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -eq 'SharpCompress' }).Count`)).toEqual(['0'])
    })

    it.each(TREE_FORMATS)('lists and reads $ext like a folder', async ({ ext, kind, write, make }) => {
      const file = make(join(dir, 'list', `t${ext}`))
      const root = await s.request('list', { path: file })
      expect(root).toMatchObject({ provider: 'Archive', path: file, archive: file, archiveFormat: kind, archiveOps: { write } })
      expect(root.items.map((i) => `${i.n}${i.d ? '/' : ''}`)).toEqual(['src/'])
      expect(await names(join(file, 'src'))).toEqual(['a.txt', 'sub/'])
      const a = (await s.request('list', { path: join(file, 'src') })).items.find((i) => i.n === 'a.txt')
      expect(a?.s).toBe(5)
      // RAR 4 keeps local time without a zone; the others UTC.
      if (ext !== '.rar') expect(Math.round((a?.m ?? 0) / 1000)).toBe(FIXTURE_TIME)
      expect((await s.request('read', { path: join(file, 'src', 'sub', 'b.txt') })).text).toBe('beta')
      expect(await s.request('dirSize', { path: join(file, 'src') })).toMatchObject({ size: 9, files: 2, dirs: 1 })
      await expect(s.request('list', { path: join(file, 'nope') })).rejects.toThrow(/Not found/)
    })

    it('lists a tar made with "tar -C dir ." without a "." folder, and shows the last of two entries of one name', async () => {
      const file = writeTar(join(dir, 'list', 'dot.tar'), [
        { name: './', type: 'dir' },
        { name: './x.txt', text: 'old' },
        { name: './d/', type: 'dir' },
        { name: './x.txt', text: 'newer' },
      ])
      expect(await names(file)).toEqual(['d/', 'x.txt'])
      expect((await s.request('read', { path: join(file, 'x.txt') })).text).toBe('newer')
    })

    it('reads every stream of an xz file, not only the first', async () => {
      const file = save(join(dir, 'list', 'two.xz'), Buffer.concat([TAR_XZ, Buffer.alloc(4), TAR_XZ]))
      // The decoded length: a tar reader would stop at the first tar's end and hide the difference.
      const one = await lines(
        `$s = [PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.SharpStreams').GetMethod('ReadXz').Invoke($null, @([IO.File]::OpenRead(${q(file)}))); $m = [IO.MemoryStream]::new(); $s.CopyTo($m); $s.Dispose(); $m.Length / 512`,
      )
      const single = await lines(
        `$s = [PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.SharpStreams').GetMethod('ReadXz').Invoke($null, @([IO.MemoryStream]::new([Convert]::FromBase64String(${q(TAR_XZ.toString('base64'))})))); $m = [IO.MemoryStream]::new(); $s.CopyTo($m); $m.Length / 512`,
      )
      expect(Number(one[0])).toBe(2 * Number(single[0]))
    })

    it('shows a single compressed file as one entry', async () => {
      const file = save(join(dir, 'list', 'notes.txt.gz'), gzipSync('some notes'))
      const root = await s.request('list', { path: file })
      expect(root).toMatchObject({ archiveFormat: 'gz', archiveOps: { write: false } })
      expect(root.items).toMatchObject([{ n: 'notes.txt', d: false, s: -1 }])
      expect(await s.request('read', { path: join(file, 'notes.txt') })).toMatchObject({ text: 'some notes', size: 10 })
    })

    it('opens by content: a RAR named .zip, and any archive under another name, read-only', async () => {
      expect(await names(join(writeRar4(join(dir, 'list', 'renamed.zip'), TREE), 'src'))).toEqual(['a.txt', 'sub/'])
      const doc = writeTarGz(join(dir, 'list', 'app.docx'), TREE)
      expect(await s.request('list', { path: doc })).toMatchObject({ provider: 'Archive', archive: doc, archiveOps: { write: false } })
      expect(await names(join(doc, 'src'))).toEqual(['a.txt', 'sub/'])
      writeFileSync(join(dir, 'list', 'text.7z'), 'just text')
      await expect(s.request('list', { path: join(dir, 'list', 'text.7z') })).rejects.toThrow(/Not a supported archive/)
      await expect(s.request('list', { path: join(dir, 'a.txt') })).rejects.toThrow(/Not a supported archive/)
    })

    it('shows the new content of a replaced archive', async () => {
      const file = writeTarGz(join(dir, 'list', 'again.tar.gz'), [{ name: 'one.txt', text: '1' }])
      expect(await names(file)).toEqual(['one.txt'])
      writeTarGz(file, [{ name: 'two.txt', text: '22' }, { name: 'three.txt', text: '3' }])
      expect(await names(file)).toEqual(['three.txt', 'two.txt'])
    })

    it('lists an archive with encrypted content and says that it cannot be read yet', async () => {
      const file = writeRar4(join(dir, 'list', 'secret.rar'), [{ name: 'p.txt', text: '0123456789abcdef', encrypted: true }])
      expect(await names(file)).toEqual(['p.txt'])
      await expect(s.request('read', { path: join(file, 'p.txt') })).rejects.toThrow('Password-protected archives are not supported yet')
    })

    const range = async (path: string, offset: number, length: number): Promise<string> =>
      Buffer.from((await s.request('readRange', { path, offset, length })).data, 'base64').toString()

    it.each([
      ['tar.gz', (f: string) => writeTarGz(f, TREE)],
      ['7z', (f: string) => save(f, SOLID_7Z)],
      ['rar', (f: string) => writeRar4(f, TREE)],
    ] as const)('views the bytes of a file in a .%s: any range, find, a local copy', async (ext, make) => {
      const file = make(join(dir, 'view', `v.${ext}`))
      const a = join(file, 'src', 'a.txt')
      expect(await range(a, 3, 100)).toBe('ha')
      expect(await range(a, 0, 3)).toBe('alp')
      const hit = await s.request('findBytes', { path: a, patterns: [Buffer.from('ph').toString('base64')], ignoreCase: false, from: 0, back: false })
      expect(hit).toMatchObject({ offset: 2, size: 5 })
      const local = (await s.request('media', { path: join(file, 'src', 'sub', 'b.txt'), decode: false })).path
      expect(readFileSync(local, 'utf8')).toBe('beta')
      // Stepping back to an earlier file.
      expect(await range(a, 0, 5)).toBe('alpha')
    })

    it('lets the archive be renamed and deleted right after viewing', async () => {
      const file = writeTarGz(join(dir, 'view', 'free.tar.gz'), TREE)
      expect(await range(join(file, 'src', 'a.txt'), 0, 5)).toBe('alpha')
      const seven = save(join(dir, 'view', 'free.7z'), SOLID_7Z)
      expect(await range(join(seven, 'src', 'a.txt'), 0, 5)).toBe('alpha')
      for (const f of [file, seven]) {
        renameSync(f, f + '.moved')
        rmSync(f + '.moved')
        expect(existsSync(f)).toBe(false)
      }
    })

    it('refuses to extract an entry for viewing outside its folder', async () => {
      const file = writeTar(join(dir, 'view', 'evil.tar'), [{ name: '../../out.txt', text: 'x' }])
      await expect(s.request('media', { path: `${file}\\..\\..\\out.txt`, decode: false })).rejects.toThrow(/Unsafe path/)
    })

    it('says that a slow archive is still being read, and has it the next time', async () => {
      // Big enough that decoding takes longer than the wait of 1 ms.
      const file = writeTarGz(join(dir, 'view', 'slow.tar.gz'), [{ name: 'big.txt', text: randomBytes(45_000_000).toString('base64') }, { name: 'end.txt', text: 'end' }])
      await typed(`$env:PWSHCMD_ARCHIVE_WAIT_MS = '1'`)
      try {
        await expect(s.request('list', { path: file })).rejects.toThrow(/Still reading the archive/)
        await expect.poll(() => names(file).catch(() => []), { timeout: 15000 }).toEqual(['big.txt', 'end.txt'])
        await expect(range(join(file, 'end.txt'), 0, 3)).rejects.toThrow(/Still reading the archive/)
        await expect.poll(() => range(join(file, 'end.txt'), 0, 3).catch(() => ''), { timeout: 15000 }).toBe('end')
      } finally {
        await typed(`Remove-Item Env:PWSHCMD_ARCHIVE_WAIT_MS`)
      }
    }, 60000)

    it('leaves no decoded copies behind', async () => {
      const copies = `@(Get-ChildItem (Join-Path ([IO.Path]::GetTempPath()) 'pwshCommander\\copies') -Filter "$PID-*" -File -ErrorAction Ignore).Count`
      await typed(`[PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.ArchiveCache').GetMethod('CloseCopies').Invoke($null, @())`)
      await expect.poll(() => lines(copies), { timeout: 10000 }).toEqual(['0'])
    }, 20000)

    it('finds names and text in every format, and leaves files under other names alone', async () => {
      const root = join(dir, 'findin')
      for (const f of TREE_FORMATS) f.make(join(root, `f${f.ext}`))
      writeTarGz(join(root, 'app.jar'), TREE)
      const found = (args: string) => lines(`(Find-PcItem -Path ${q(root)} ${args} -SearchArchive).FullName`)
      const all = (name: string) => TREE_FORMATS.map((f) => join(root, `f${f.ext}`, 'src', name)).sort()
      expect((await found("-Name 'a.txt'")).sort()).toEqual(all('a.txt'))
      expect((await found("-Name '*.txt' -Text 'beta'")).sort()).toEqual(all('sub\\b.txt'))
      expect(await found("-Name 'b.txt' -Depth 2")).toEqual([])
      // An archive opened under another name can be searched itself.
      expect(await lines(`(Find-PcItem -Path ${q(join(root, 'app.jar'))} -Name 'b.txt').FullName`)).toEqual([join(root, 'app.jar', 'src', 'sub', 'b.txt')])
    }, 60000)

    it('decodes a solid archive once for a text search', async () => {
      const file = save(join(dir, 'findonce', 'one.7z'), SOLID_7Z)
      const decodes = `[PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.ArchiveReaders').GetField('Decodes').GetValue($null)`
      const before = Number((await lines(decodes))[0])
      expect(await lines(`(Find-PcItem -Path ${q(file)} -Name '*.txt' -Text 'a').FullName`)).toHaveLength(2)
      expect(Number((await lines(decodes))[0]) - before).toBe(1)
    })

    it('explains archives and their entries, naming the format', async () => {
      const file = save(join(dir, 'explain', 'x.7z'), SOLID_7Z)
      const whole = await s.request('describe', { path: file, maxBytes: 65536 })
      expect(whole.facts.summary).toMatch(/7z archive.*2 files.*unpacked/)
      expect(whole.text).toContain('a.txt')
      const entry = await s.request('describe', { path: join(file, 'src', 'a.txt'), maxBytes: 65536 })
      expect(entry.facts.summary).toContain('in a 7z archive')
      expect(entry.text).toBe('alpha')
      expect((await s.request('describe', { path: join(file, 'src'), maxBytes: 65536 })).facts.summary).toContain('Folder in a 7z archive')
    }, 60000)

    const decodes = async (): Promise<number> =>
      Number((await lines(`[PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.ArchiveReaders').GetField('Decodes').GetValue($null)`))[0])
    const text = (...p: string[]): string => readFileSync(join(...p), 'utf8')

    it.each(TREE_FORMATS)('unpacks $ext, whole and one folder out of it', async ({ ext, make }) => {
      const file = make(join(dir, 'unpack', `backup${ext}`))
      const out = join(dir, 'unpack', `out${ext}`)
      expect((await typed(ps.unpackCmd(q(file), out)))?.success).toBe(true)
      expect([text(out, 'src', 'a.txt'), text(out, 'src', 'sub', 'b.txt')]).toEqual(['alpha', 'beta'])
      expect((await typed(ps.archiveCopyCmd(q(join(file, 'src', 'sub')), join(out, 'one'), false)))?.success).toBe(true)
      expect(text(out, 'one', 'sub', 'b.txt')).toBe('beta')
      // Into a folder named after the archive, without its whole extension.
      expect((await typed(ps.unpackCmd(q(file), join(out, 'subs'), false, true)))?.success).toBe(true)
      expect(text(out, 'subs', ext === '.v5.rar' ? 'backup.v5' : 'backup', 'src', 'a.txt')).toBe('alpha')
    }, 30000)

    it('unpacks a single compressed file', async () => {
      const file = save(join(dir, 'unpack', 'readme.md.gz'), gzipSync('read me'))
      expect((await typed(ps.unpackCmd(q(file), join(dir, 'unpack', 'single'))))?.success).toBe(true)
      expect(text(dir, 'unpack', 'single', 'readme.md')).toBe('read me')
    })

    it('unpacks in a job and as administrator, where the libraries load anew', async () => {
      const file = save(join(dir, 'unpack', 'job.7z'), SOLID_7Z)
      await typed(ps.jobCmd('Unpack', q(file), join(dir, 'unpack', 'job')))
      await expect.poll(() => existsSync(join(dir, 'unpack', 'job', 'src', 'sub', 'b.txt')), { timeout: 20000 }).toBe(true)
      expect((await typed(ps.adminCmd(ps.unpackCmd(q(file), join(dir, 'unpack', 'admin')))))?.success).toBe(true)
      expect(text(dir, 'unpack', 'admin', 'src', 'a.txt')).toBe('alpha')
    }, 60000)

    const HOSTILE: FixtureEntry[] = [
      { name: '../esc1.txt', text: 'x' },
      { name: 'ok/../../esc2.txt', text: 'x' },
      { name: 'C:/esc3.txt', text: 'x' },
      { name: '/esc4.txt', text: 'x' },
      { name: 'good.txt:ads', text: 'x' },
      { name: 'good.txt', text: 'fine' },
    ]
    it.each([
      ['tar', writeTar],
      ['tar.gz', writeTarGz],
      ['v4.rar', writeRar4],
      ['v5.rar', writeRar5],
    ] as const)('refuses hostile names in a .%s, unpacks the rest and keeps the Mark of the Web', async (ext, write) => {
      const base = join(dir, 'evil', ext)
      const file = write(join(base, `evil.${ext}`), HOSTILE)
      await typed(`Set-Content -LiteralPath ${q(file)} -Stream Zone.Identifier -Value "[ZoneTransfer]\`r\`nZoneId=3"`)
      const out = join(base, 'a', 'out')
      expect((await typed(ps.unpackCmd(q(file), out)))?.success).toBe(false)
      expect(text(out, 'good.txt')).toBe('fine')
      expect(text(out, 'good.txt:Zone.Identifier')).toContain('ZoneId=3')
      expect(existsSync(join(out, 'good.txt:ads'))).toBe(false)
      const outside = [base, join(base, 'a'), 'C:\\'].flatMap((d) => ['esc1.txt', 'esc2.txt', 'esc3.txt', 'esc4.txt'].map((n) => join(d, n)))
      expect(outside.filter((f) => existsSync(f))).toEqual([])
    }, 30000)

    it('unpacks hard links as copies, also alone, and skips symbolic links with a warning', async () => {
      const file = writeTarGz(join(dir, 'links', 'l.tar.gz'), [
        { name: 'd/orig.txt', text: 'shared' },
        { name: 'd/hard.txt', type: 'hardlink', link: 'd/orig.txt' },
        { name: 'd/soft.txt', type: 'symlink', link: '../../../etc/passwd' },
      ])
      const out = join(dir, 'links', 'out')
      const warned = join(dir, 'links', 'warn.txt')
      expect((await typed(`${ps.unpackCmd(q(file), out)} -WarningVariable w; $w | Set-Content ${q(warned)}`))?.success).toBe(true)
      expect(text(out, 'd', 'hard.txt')).toBe('shared')
      expect(existsSync(join(out, 'd', 'soft.txt'))).toBe(false)
      expect(readFileSync(warned, 'utf8')).toContain('soft.txt')
      expect((await typed(ps.archiveCopyCmd(q(join(file, 'd', 'hard.txt')), join(out, 'alone'), false)))?.success).toBe(true)
      expect(text(out, 'alone', 'hard.txt')).toBe('shared')
      expect((await s.request('read', { path: join(file, 'd', 'hard.txt') })).text).toBe('shared')
    }, 30000)

    it('decodes a solid archive once when unpacking it, a compressed tar at most twice', async () => {
      const seven = save(join(dir, 'once', 'o.7z'), SOLID_7Z)
      let before = await decodes()
      await typed(ps.unpackCmd(q(seven), join(dir, 'once', 'a')))
      expect((await decodes()) - before).toBe(1)
      const tgz = writeTarGz(join(dir, 'once', 'o.tar.gz'), [...TREE, { name: 'top.txt', text: 't' }])
      before = await decodes()
      await typed(ps.unpackCmd(q(tgz), join(dir, 'once', 'b')))
      expect(text(dir, 'once', 'b', 'top.txt')).toBe('t')
      expect((await decodes()) - before).toBeLessThanOrEqual(2)
    }, 30000)

    it('fails on a truncated archive and leaves no file that is only half there', async () => {
      // Random text does not compress, so the cut is inside big.txt.
      const big = Array.from({ length: 200_000 }, () => Math.random().toString(36).slice(2, 7)).join('')
      const whole = writeTarGz(join(dir, 'cut', 'whole.tar.gz'), [{ name: 'first.txt', text: 'first' }, { name: 'big.txt', text: big }])
      // Listed whole, then cut to the same name: as if the download had stopped.
      const cut = save(join(dir, 'cut', 'cut.tar'), readFileSync(writeTar(join(dir, 'cut', 'w.tar'), [{ name: 'first.txt', text: 'first' }, { name: 'big.txt', text: big }])).subarray(0, 300_000))
      const cutGz = save(join(dir, 'cut', 'cut.tar.gz'), readFileSync(whole).subarray(0, 300_000))
      for (const f of [cut, cutGz]) {
        const out = `${f}.out`
        expect((await typed(ps.unpackCmd(q(f), out)))?.success).toBe(false)
        expect(existsSync(join(out, 'big.txt'))).toBe(false)
      }
    }, 30000)

    it('fails on a gzip file cut short, also in its last bytes; joined parts and padding are fine', async () => {
      const text = Array.from({ length: 100_000 }, () => Math.random().toString(36).slice(2, 7)).join('')
      const gz = gzipSync(text)
      const unpack = async (name: string, data: Buffer): Promise<string | null> => {
        const file = save(join(dir, 'gz', name), data)
        const out = `${file}.out`
        const ok = (await typed(ps.unpackCmd(q(file), out)))?.success
        const written = join(out, name.replace(/\.gz$/, ''))
        expect(ok).toBe(existsSync(written))
        return existsSync(written) ? readFileSync(written, 'utf8') : null
      }
      expect(await unpack('cut.txt.gz', gz.subarray(0, Math.floor(gz.length * 0.6)))).toBeNull()
      expect(await unpack('trailer.txt.gz', gz.subarray(0, gz.length - 3))).toBeNull()
      expect(await unpack('whole.txt.gz', gz)).toBe(text)
      expect(await unpack('joined.txt.gz', Buffer.concat([gz, gzipSync('end')]))).toBe(`${text}end`)
      expect(await unpack('padded.txt.gz', Buffer.concat([gz, Buffer.alloc(512)]))).toBe(text)
      expect(await unpack('empty.txt.gz', gzipSync(''))).toBe('')
    }, 60000)

    it('fails on damaged content in a 7z and a RAR, and keeps the file it would have replaced', async () => {
      const text = Array.from({ length: 50_000 }, () => Math.random().toString(36).slice(2, 7)).join('')
      const root = join(dir, 'damaged')
      const big = save(join(root, 'big.txt'), Buffer.from(text))
      const seven = join(root, 'd.7z')
      expect((await typed(ps.packCmd(q(big), seven)))?.success).toBe(true)
      const rar = writeRar4(join(root, 'd.rar'), [{ name: 'big.txt', text }])
      for (const file of [seven, rar]) {
        const data = readFileSync(file)
        data[Math.floor(data.length / 2)] ^= 0x10
        writeFileSync(file, data)
        const out = `${file}.out`
        expect((await typed(ps.unpackCmd(q(file), out)))?.success, file).toBe(false)
        expect(existsSync(join(out, 'big.txt')), file).toBe(false)
        // -Force: over an existing file, which stays as it was.
        const old = save(join(out, 'big.txt'), Buffer.from('old'))
        expect((await typed(`${ps.unpackCmd(q(file), out)} -Force`))?.success, file).toBe(false)
        expect(readFileSync(old, 'utf8'), file).toBe('old')
        expect(readdirSync(out), file).toEqual(['big.txt'])
      }
    }, 60000)

    it('unpacks a plain tar in one pass, not one per file', async () => {
      const file = writeTar(join(dir, 'pass', 'many.tar'), Array.from({ length: 50 }, (_, i) => ({ name: `d/f${i}.txt`, text: String(i) })))
      const passes = `[PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.ArchiveReaders').GetField('TarPasses').GetValue($null)`
      const before = Number((await lines(passes))[0])
      expect(before).toBeGreaterThan(0)
      const out = join(dir, 'pass', 'out')
      expect((await typed(ps.unpackCmd(q(file), out)))?.success).toBe(true)
      expect(readdirSync(join(out, 'd'))).toHaveLength(50)
      expect(Number((await lines(passes))[0]) - before).toBeLessThanOrEqual(2) // the listing and the unpacking
    }, 30000)

    describe('huge content', () => {
      const copies = `(Get-ChildItem (Join-Path ([IO.Path]::GetTempPath()) 'pwshCommander\\copies') -Filter "$PID-*" -File -ErrorAction Ignore | Measure-Object Length -Sum -Maximum)`
      const close = `[PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.ArchiveCache').GetMethod('CloseCopies').Invoke($null, @())`
      // Parts of 100 MB of zeros, 100 KB each.
      const zeros = (name: string, parts: number): string => {
        const part = gzipSync(Buffer.alloc(100 << 20))
        return save(join(dir, 'huge', name), Buffer.concat(Array.from({ length: parts }, () => part)))
      }

      it('shows the start of a large file without unpacking all of it', async () => {
        await typed(close)
        const file = zeros('dump.sql.gz', 2)
        const head = await s.request('read', { path: join(file, 'dump.sql'), max: 4096 })
        expect(head).toMatchObject({ size: -1, truncated: true, binary: true })
        expect(await lines(`[string][int]${copies}.Count`)).toEqual(['0'])
        const d = await s.request('describe', { path: join(file, 'dump.sql'), maxBytes: 4096 })
        expect(JSON.stringify(d)).toMatch(/Over 64/)
        expect(await lines(`[string][int]${copies}.Count`)).toEqual(['0'])
      }, 60000)

      it('stops unpacking a copy that nobody waits for any more', async () => {
        const file = zeros('film.bin.gz', 40)
        await typed(`$env:PWSHCMD_ARCHIVE_WAIT_MS = '1'`)
        await s.request('list', { path: file }).catch(() => {})
        await expect.poll(() => s.request('list', { path: file }).then(() => true, () => false)).toBe(true)
        await expect(s.request('readRange', { path: join(file, 'film.bin'), offset: 0, length: 16 })).rejects.toThrow(/Still reading/)
        await typed(`Remove-Item Env:PWSHCMD_ARCHIVE_WAIT_MS; ${close}`)
        expect(await lines(`Start-Sleep -Milliseconds 300; [string][int]${copies}.Count`)).toEqual(['0'])
      }, 60000)
    })

    it('refuses to move out of an archive that cannot be changed, and says to copy', async () => {
      const file = save(join(dir, 'ro', 'r.7z'), SOLID_7Z)
      const err = join(dir, 'ro', 'err.txt')
      expect((await typed(ps.archiveCopyCmd(q(join(file, 'src')), join(dir, 'ro', 'out'), true)))?.success).toBe(false)
      await typed(`"$($Error[0])" | Set-Content ${q(err)}`)
      expect(readFileSync(err, 'utf8')).toMatch(/read-only.*copy/i)
      expect(existsSync(join(dir, 'ro', 'out', 'src'))).toBe(false)
    })
  })
})
