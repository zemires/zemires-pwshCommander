// Integration test (pnpm test:int): archives other than zip (7z, RAR, the tar family, single compressed files):
// which files are archives, listing, viewing and unpacking. Writing them: archive-write.int.test.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { FIXTURE_TIME, save, TAR_XZ, TREE, TREE_FORMATS, writeRar4, writeTar, writeTarGz } from './archiveFixtures'
import { dir, s, useBridgeSession } from './bridgeSession'
import { q } from '../../src/renderer/src/lib/ps'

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
      expect([...exts].sort()).toEqual(
        ['.zip', '.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tbz', '.tar.zst', '.tzst', '.tar.xz', '.txz', '.7z', '.rar', '.gz', '.bz2', '.zst', '.xz'].sort(),
      )
      expect(exts.indexOf('.tar.gz')).toBeLessThan(exts.indexOf('.gz'))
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
      // A tar that ends after its first part: the content is named .xz, so it is read as what it holds.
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
  })
})
