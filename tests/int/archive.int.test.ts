// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): zip archives as folders: listing, copy in and out, move, delete, rename, pack and unpack.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { waitFor } from './helpers'
import { dir, s, useBridgeSession } from './bridgeSession'
import * as ps from '../../src/renderer/src/lib/ps'

describe('PwshSession + bridge', () => {
  useBridgeSession()

  describe('zip archives', () => {
    const typed = (script: string) => s.request('run', { kind: 'typed', script })
    let src: string
    let zip: string

    beforeAll(() => {
      src = join(dir, 'zsrc')
      mkdirSync(join(src, 'deep'), { recursive: true })
      writeFileSync(join(src, 'one.txt'), 'first')
      writeFileSync(join(src, 'deep', 'two.txt'), 'second')
      zip = join(dir, 'zout', 'pack.zip')
    })

    it('packs with the generated command and lists the archive like a folder', async () => {
      expect((await typed(ps.packCmd(q(src), zip)))?.success).toBe(true)
      const root = await s.request('list', { path: zip })
      expect(root).toMatchObject({ provider: 'Archive', path: zip, parent: join(dir, 'zout'), archive: zip })
      // Inside a zip, the space of the drive the archive is on.
      expect(root.space?.total).toBe((await s.request('list', { path: dir })).space?.total)
      expect(root.items.map((i) => `${i.n}${i.d ? '/' : ''}`)).toEqual(['zsrc/'])
      const inner = await s.request('list', { path: join(zip, 'zsrc') })
      expect(inner.parent).toBe(zip)
      expect(inner.items.map((i) => `${i.n}${i.d ? '/' : ''}`).sort()).toEqual(['deep/', 'one.txt'])
      expect(inner.items.find((i) => i.n === 'one.txt')?.s).toBe(5)
      await expect(s.request('list', { path: join(zip, 'nope') })).rejects.toThrow(/Not found/)
    }, 20000)

    it('lists folders and archives on a share without a drive letter, without the provider prefix', async (ctx) => {
      // The temporary folder through the administrative share: \\localhost\C$\…
      const unc = (p: string): string => `\\\\localhost\\${p[0]}$${p.slice(2)}`
      if (!existsSync(unc(dir))) return ctx.skip()
      const share = await s.request('list', { path: `Microsoft.PowerShell.Core\\FileSystem::${unc(join(dir, 'zout'))}` })
      expect(share).toMatchObject({ provider: 'FileSystem', path: unc(join(dir, 'zout')), parent: unc(dir) })
      expect(share.items.map((i) => i.n)).toContain('pack.zip')
      const root = await s.request('list', { path: `Microsoft.PowerShell.Core\\FileSystem::${unc(zip)}` })
      expect(root).toMatchObject({ provider: 'Archive', path: unc(zip), archive: unc(zip) })
      expect(root.items.map((i) => i.n)).toEqual(['zsrc'])
      // A cd typed onto the share reports the plain path to the panels.
      const loc = waitFor(s, 'loc')
      await typed(`Set-Location -LiteralPath ${q(unc(dir))}`)
      expect((await loc).path).toBe(unc(dir))
      await typed(`Set-Location -LiteralPath ${q(dir)}`)
    }, 20000)

    it('reads and sizes entries inside an archive', async () => {
      const head = await s.request('read', { path: join(zip, 'zsrc', 'deep', 'two.txt') })
      expect(head.text).toBe('second')
      expect(await s.request('dirSize', { path: join(zip, 'zsrc') })).toMatchObject({ size: 11, files: 2 })
    })

    it('copies in, moves, renames, makes folders and deletes inside an archive', async () => {
      const z = (...p: string[]): string => join(zip, 'zsrc', ...p)
      expect((await typed(ps.archiveMkdirCmd(z('new'))))?.success).toBe(true)
      expect((await typed(ps.archiveCopyCmd(q(join(dir, 'a.txt')), z('new'), false)))?.success).toBe(true)
      expect((await typed(ps.archiveCopyCmd(q(z('one.txt')), z('deep'), true)))?.success).toBe(true)
      expect((await typed(ps.archiveRenameCmd(z('deep'), 'renamed')))?.success).toBe(true)
      const names = async (p: string): Promise<string[]> => (await s.request('list', { path: p })).items.map((i) => i.n).sort()
      expect(await names(z())).toEqual(['new', 'renamed'])
      expect(await names(z('new'))).toEqual(['a.txt'])
      expect(await names(z('renamed'))).toEqual(['one.txt', 'two.txt'])
      expect((await typed(ps.archiveRemoveCmd(q(z('new', 'a.txt')))))?.success).toBe(true)
      expect(await names(z('new'))).toEqual([]) // the emptied folder stays
      // A failing item is an error ($? false), like Copy-Item.
      expect((await typed(ps.archiveCopyCmd(q(z('renamed')), z('renamed', 'one.txt'), false)))?.success).toBe(false)
    }, 30000)

    it('copies out of an archive and unpacks whole archives', async () => {
      const out1 = join(dir, 'zcopy')
      expect((await typed(ps.archiveCopyCmd(q(join(zip, 'zsrc', 'renamed')), out1, false)))?.success).toBe(true)
      expect(readFileSync(join(out1, 'renamed', 'two.txt'), 'utf8')).toBe('second')
      const out2 = join(dir, 'zunpack')
      expect((await typed(ps.unpackCmd(q(zip), out2)))?.success).toBe(true)
      expect(readFileSync(join(out2, 'zsrc', 'renamed', 'one.txt'), 'utf8')).toBe('first')
      expect(existsSync(join(out2, 'zsrc', 'new'))).toBe(true)
      // -Subfolder: into a folder named after the archive (pack.zip → pack\).
      const out3 = join(dir, 'zunpacksub')
      expect((await typed(ps.unpackCmd(q(zip), out3, false, true)))?.success).toBe(true)
      expect(readFileSync(join(out3, 'pack', 'zsrc', 'renamed', 'one.txt'), 'utf8')).toBe('first')
      expect(existsSync(join(out3, 'zsrc'))).toBe(false)
    }, 20000)

    it('refuses entries that would land outside the destination and keeps the Mark of the Web', async () => {
      const evil = join(dir, 'zevil', 'evil.zip')
      mkdirSync(dirname(evil), { recursive: true })
      const entries = ['../escape.txt', 'ok/../../escape2.txt', 'C:/escape3.txt', 'good.txt'].map(q).join(',')
      const make =
        `$f = [IO.File]::Create(${q(evil)}); $z = [IO.Compression.ZipArchive]::new($f, 'Create'); ` +
        `foreach ($n in ${entries}) { $w = [IO.StreamWriter]::new($z.CreateEntry($n).Open()); $w.Write('x'); $w.Dispose() }; ` +
        `$z.Dispose(); Set-Content -LiteralPath ${q(evil)} -Stream Zone.Identifier -Value "[ZoneTransfer]\`r\`nZoneId=3"`
      expect((await typed(make))?.success).toBe(true)

      const out = join(dir, 'zevil', 'out')
      // The hostile sources fail ($? false); the good one is still unpacked.
      expect((await typed(ps.unpackCmd(q(evil), out)))?.success).toBe(false)
      expect(readFileSync(join(out, 'good.txt'), 'utf8')).toBe('x')
      expect(readFileSync(join(out, 'good.txt:Zone.Identifier'), 'utf8')).toContain('ZoneId=3')
      for (const p of [join(dir, 'zevil', 'escape.txt'), join(dir, 'escape2.txt'), join(dir, 'zevil', 'escape2.txt'), 'C:\\escape3.txt'])
        expect(existsSync(p)).toBe(false)

      // Copying the folder out of the archive and viewing the entry are refused too.
      expect((await typed(ps.archiveCopyCmd(q(`${evil}\\ok`), out, false)))?.success).toBe(false)
      expect(existsSync(join(dir, 'zevil', 'escape2.txt'))).toBe(false)
      await expect(s.request('media', { path: `${evil}\\ok\\..\\..\\escape2.txt`, decode: false })).rejects.toThrow(/Unsafe path/)
    }, 30000)

    it('refuses to unpack a zip that is not named .zip, so a ".." entry cannot copy the folder it sits in', async () => {
      // A zip under another extension: "C:\…\evil.jar\.." is not read as an entry, it is the jar's folder.
      const base = join(dir, 'zjar')
      const jar = join(base, 'evil.jar')
      mkdirSync(base, { recursive: true })
      writeFileSync(join(base, 'secret.txt'), 'local')
      const make =
        `$f = [IO.File]::Create(${q(jar)}); $z = [IO.Compression.ZipArchive]::new($f, 'Create'); ` +
        `foreach ($n in ${['../x.txt', 'good.txt'].map(q).join(',')}) { $w = [IO.StreamWriter]::new($z.CreateEntry($n).Open()); $w.Write('x'); $w.Dispose() }; ` +
        `$z.Dispose()`
      expect((await typed(make))?.success).toBe(true)

      for (const sub of [false, true]) {
        // Outside the jar's folder: inside it, "cannot copy a folder into itself" would hide the bug.
        const out = join(dir, sub ? 'zjaroutsub' : 'zjarout')
        expect((await typed(ps.unpackCmd(q(jar), out, false, sub)))?.success).toBe(false)
        expect(existsSync(join(out, 'secret.txt'))).toBe(false)
        expect(existsSync(join(out, 'evil', 'secret.txt'))).toBe(false)
        expect(existsSync(join(out, 'zjar'))).toBe(false)
      }
    }, 30000)
  })
})
