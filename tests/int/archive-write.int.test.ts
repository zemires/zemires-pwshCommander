// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): creating archives other than zip, and changing the tar family.
// Reading them: archive-formats.int.test.ts.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { type FixtureEntry, readTar, save, SOLID_7Z, TAR_BZ2, TAR_ZST, TREE, writeTar, writeTarGz } from './archiveFixtures'
import { dir, s, useBridgeSession } from './bridgeSession'
import type { BridgeEvent, OverwriteAnswer } from '../../src/shared/protocol'
import { q } from '../../src/renderer/src/lib/ps'
import * as ps from '../../src/renderer/src/lib/ps'

const typed = (script: string) => s.request('run', { kind: 'typed', script })
const text = (...p: string[]): string => readFileSync(join(...p), 'utf8')
const tarExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

/** Runs script; its errors as text (one per line) and whether it succeeded. */
async function failing(script: string): Promise<{ ok: boolean; errors: string }> {
  const file = join(dir, 'errors.txt')
  const r = await typed(`$Error.Clear(); ${script}`)
  await typed(`Set-Content -LiteralPath ${q(file)} -NoNewline -Value ((@($Error) | ForEach-Object { "$_" }) -join "\`n")`)
  return { ok: r?.success ?? false, errors: readFileSync(file, 'utf8') }
}

/** Answers the overwrite questions asked while run() runs; returns their targets. */
async function answering(answer: OverwriteAnswer, run: () => Promise<unknown>): Promise<string[]> {
  const asked: string[] = []
  const on = (e: BridgeEvent): void => {
    if (e.t !== 'overwrite') return
    asked.push(e.target)
    void s.request('overwrite', { ask: e.ask, answer })
  }
  s.on('event', on)
  try {
    await run()
    return asked
  } finally {
    s.off('event', on)
  }
}

/** Every entry below path as "name=content" or "name/", through the bridge. */
async function tree(path: string, prefix = ''): Promise<string[]> {
  const found: string[] = []
  for (const i of (await s.request('list', { path })).items) {
    if (i.d) found.push(`${prefix}${i.n}/`, ...(await tree(join(path, i.n), `${prefix}${i.n}/`)))
    else found.push(`${prefix}${i.n}=${(await s.request('read', { path: join(path, i.n) })).text}`)
  }
  return found.sort()
}

const file = (path: string, content: string): string => save(path, Buffer.from(content))
const leftovers = (folder: string): string[] => readdirSync(folder).filter((n) => n.includes('.tmp'))

describe('PwshSession + bridge', () => {
  useBridgeSession()

  describe('creating archives', () => {
    it.each(['.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tar.zst', '.7z'])('packs a folder into a new %s, with names and times', async (ext) => {
      const root = join(dir, 'new', ext, 'src')
      const time = new Date(Date.UTC(2023, 6, 8, 9, 10, 12))
      const long = `${'long-name-'.repeat(12)}é.txt`
      file(join(root, 'a.txt'), 'alpha')
      file(join(root, 'sub', long), 'beta')
      file(join(root, 'nothing.txt'), '')
      mkdirSync(join(root, 'hollow'))
      utimesSync(join(root, 'a.txt'), time, time)
      const made = join(dir, 'new', ext, `made${ext}`)
      expect(await failing(ps.packCmd(q(root), made))).toEqual({ ok: true, errors: '' })
      expect(await tree(made)).toEqual(['src/', 'src/a.txt=alpha', 'src/hollow/', 'src/nothing.txt=', `src/sub/`, `src/sub/${long}=beta`].sort())
      const out = join(dir, 'new', ext, 'out')
      expect((await typed(ps.unpackCmd(q(made), out)))?.success).toBe(true)
      expect(text(out, 'src', 'sub', long)).toBe('beta')
      expect(statSync(join(out, 'src', 'a.txt')).mtimeMs).toBe(time.getTime())
      expect(leftovers(dirname(made))).toEqual([])
      if (ext === '.tar.gz' || ext === '.7z') expect(execFileSync(tarExe, ['-tf', made], { encoding: 'utf8' })).toContain('src/a.txt')
    }, 30000)

    it.each(['.gz', '.bz2', '.zst'])('packs one file into a %s, and refuses several', async (ext) => {
      const a = file(join(dir, 'single', ext, 'a.txt'), 'only me')
      const b = file(join(dir, 'single', ext, 'b.txt'), 'me too')
      const one = join(dir, 'single', ext, `a.txt${ext}`)
      expect(await failing(ps.packCmd(q(a), one))).toEqual({ ok: true, errors: '' })
      expect(await tree(one)).toEqual(['a.txt=only me'])
      const two = join(dir, 'single', ext, `two${ext}`)
      const r = await failing(ps.packCmd(`${q(a)}, ${q(b)}`, two))
      expect(r.ok).toBe(false)
      expect(r.errors).toContain('Use .tar.gz to pack several files')
      expect(existsSync(two)).toBe(false)
    })

    it('refuses formats that cannot be created, and existing archives that cannot be added to', async () => {
      const a = file(join(dir, 'refuse', 'a.txt'), 'a')
      for (const n of ['x.rar', 'x.tar.xz', 'x.xz']) {
        const r = await failing(ps.packCmd(q(a), join(dir, 'refuse', n)))
        expect(r.ok).toBe(false)
        expect(r.errors).toMatch(/cannot be created: use \.zip, \.tar/)
        expect(existsSync(join(dir, 'refuse', n))).toBe(false)
      }
      const seven = save(join(dir, 'refuse', 'there.7z'), SOLID_7Z)
      const r = await failing(ps.packCmd(q(a), seven, true))
      expect(r.errors).toMatch(/read-only/)
      expect(readFileSync(seven).equals(SOLID_7Z)).toBe(true)
    })
  })

  describe('changing tar archives', () => {
    const FORMATS: [string, (f: string) => string][] = [
      ['.tar', (f) => writeTar(f, TREE)],
      ['.tar.gz', (f) => writeTarGz(f, TREE)],
      ['.tar.bz2', (f) => save(f, TAR_BZ2)],
      ['.tar.zst', (f) => save(f, TAR_ZST)],
    ]
    const rewrites = async (): Promise<number> => {
      const f = join(dir, 'rewrites.txt')
      await typed(`[PwshCommander.Bridge.ArchiveFormats].Assembly.GetType('PwshCommander.Bridge.StagedHandle').GetField('Rewrites').GetValue($null) | Set-Content ${q(f)}`)
      return Number(readFileSync(f, 'utf8'))
    }

    it.each(FORMATS)('adds, replaces, moves, renames and deletes in a %s', async (ext, make) => {
      const base = join(dir, 'change', ext)
      const tar = make(join(base, `t${ext}`))
      const ok = async (script: string): Promise<void> => expect(await failing(script)).toEqual({ ok: true, errors: '' })

      // Add, with one rewrite for several files; the Mark of the Web stays.
      await typed(`Set-Content -LiteralPath ${q(tar)} -Stream Zone.Identifier -Value "[ZoneTransfer]\`r\`nZoneId=3"`)
      const before = await rewrites()
      await ok(ps.packCmd(`${q(file(join(base, 'n1.txt'), 'one'))}, ${q(file(join(base, 'n2.txt'), 'two'))}`, tar))
      expect((await rewrites()) - before).toBe(1)
      expect(await tree(tar)).toEqual(['n1.txt=one', 'n2.txt=two', 'src/', 'src/a.txt=alpha', 'src/sub/', 'src/sub/b.txt=beta'])
      expect(text(`${tar}:Zone.Identifier`)).toContain('ZoneId=3')

      // Replace: asked, then forced.
      const a = file(join(base, 'a.txt'), 'new alpha')
      expect(await answering('skip', () => typed(ps.archiveCopyCmd(q(a), join(tar, 'src'), false)))).toEqual([join(tar, 'src', 'a.txt')])
      expect((await s.request('read', { path: join(tar, 'src', 'a.txt') })).text).toBe('alpha')
      expect(await answering('overwrite', () => typed(ps.archiveCopyCmd(q(a), join(tar, 'src'), false)))).toHaveLength(1)
      expect((await s.request('read', { path: join(tar, 'src', 'a.txt') })).text).toBe('new alpha')
      file(a, 'forced')
      expect(await answering('cancel', () => ok(ps.archiveCopyCmd(q(a), join(tar, 'src'), false, true)))).toEqual([])

      // Move in and out.
      await ok(ps.archiveCopyCmd(q(file(join(base, 'in.txt'), 'in')), join(tar, 'src', 'sub'), true))
      expect(existsSync(join(base, 'in.txt'))).toBe(false)
      await ok(ps.archiveCopyCmd(q(join(tar, 'n1.txt')), join(base, 'out'), true))
      expect(text(base, 'out', 'n1.txt')).toBe('one')

      // Rename a folder, make one, delete; and move within the archive.
      await ok(ps.archiveRenameCmd(join(tar, 'src'), 'lib'))
      await ok(ps.archiveMkdirCmd(join(tar, 'empty')))
      await ok(ps.archiveRemoveCmd(q(join(tar, 'lib', 'sub', 'b.txt'))))
      await ok(ps.archiveCopyCmd(q(join(tar, 'n2.txt')), join(tar, 'empty'), true))
      expect(await tree(tar)).toEqual(['empty/', 'empty/n2.txt=two', 'lib/', 'lib/a.txt=forced', 'lib/sub/', 'lib/sub/in.txt=in'])
      expect(leftovers(base)).toEqual([])
    }, 60000)

    const UNIX: FixtureEntry[] = [
      { name: 'bin/', type: 'dir', mode: 0o750, uid: 7 },
      { name: 'bin/run', text: 'run it', mode: 0o755, uid: 1000 },
      { name: 'bin/hard', type: 'hardlink', link: 'bin/run', mode: 0o755, uid: 1000 },
      { name: 'bin/soft', type: 'symlink', link: '../elsewhere', mode: 0o777 },
      { name: 'Readme', text: 'upper' },
      { name: 'readme', text: 'lower' },
    ]

    it.each([
      ['.tar', writeTar, (b: Buffer) => b],
      ['.tar.gz', writeTarGz, (b: Buffer) => gunzipSync(b)],
    ] as const)('keeps permissions, owners, links and names that differ in case in a %s', async (ext, write, plain) => {
      const tar = write(join(dir, 'unix', `u${ext}`), UNIX)
      await typed(ps.packCmd(q(file(join(dir, 'unix', 'extra.txt'), 'x')), tar))
      const now = readTar(plain(readFileSync(tar)))
      expect(now.slice(0, UNIX.length)).toEqual(readTar(plain(readFileSync(write(join(dir, 'unix', `v${ext}`), UNIX)))))
      expect(now.map((e) => e.name)).toContain('extra.txt')

      // The link follows when its file is renamed, and becomes the file when that is deleted.
      await typed(ps.archiveRenameCmd(join(tar, 'bin'), 'tools'))
      expect(readTar(plain(readFileSync(tar))).find((e) => e.name === 'tools/hard')).toMatchObject({ type: '1', link: 'tools/run' })
      await typed(ps.archiveRemoveCmd(q(join(tar, 'tools', 'run'))))
      const hard = readTar(plain(readFileSync(tar))).find((e) => e.name === 'tools/hard')
      expect(hard).toMatchObject({ type: '0', text: 'run it', mode: 0o755, uid: 1000 })
      expect(readTar(plain(readFileSync(tar))).find((e) => e.name === 'tools/soft')).toMatchObject({ type: '2', link: '../elsewhere' })
    }, 30000)

    it('renames every entry of one name together: no older version comes back', async () => {
      const file = writeTar(join(dir, 'dup', 'dup.tar'), [
        { name: 'd/', type: 'dir' },
        { name: 'd/f.txt', text: 'old' },
        { name: 'd/f.txt', text: 'newer' },
      ])
      const names = async (p: string): Promise<string[]> => (await s.request('list', { path: p })).items.map((i) => i.n).sort()
      expect((await typed(ps.archiveRenameCmd(join(file, 'd', 'f.txt'), 'g.txt')))?.success).toBe(true)
      expect(await names(join(file, 'd'))).toEqual(['g.txt'])
      expect((await typed(ps.archiveRenameCmd(join(file, 'd'), 'e')))?.success).toBe(true)
      expect(await names(file)).toEqual(['e'])
      expect(await names(join(file, 'e'))).toEqual(['g.txt'])
      expect((await s.request('read', { path: join(file, 'e', 'g.txt') })).text).toBe('newer')
    })

    it('renames to a name longer than old tar headers hold', async () => {
      const tar = writeTarGz(join(dir, 'long', 'l.tar.gz'), TREE)
      const name = `${'x'.repeat(150)}é`
      await typed(ps.archiveRenameCmd(join(tar, 'src'), name))
      expect(await tree(tar)).toEqual([`${name}/`, `${name}/a.txt=alpha`, `${name}/sub/`, `${name}/sub/b.txt=beta`])
    })

    it('leaves the archive and the moved files as they were when the question is cancelled', async () => {
      const tar = writeTarGz(join(dir, 'cancel', 'c.tar.gz'), TREE)
      const was = readFileSync(tar)
      const n = file(join(dir, 'cancel', 'n.txt'), 'n')
      const a = file(join(dir, 'cancel', 'a.txt'), 'other')
      let ok: boolean | undefined
      await answering('cancel', async () => {
        ok = (await typed(ps.archiveCopyCmd(`${q(n)}, ${q(a)}`, join(tar, 'src'), true)))?.success
      })
      expect(ok).toBe(false)
      expect(readFileSync(tar).equals(was)).toBe(true)
      expect([existsSync(n), existsSync(a)]).toEqual([true, true])
      expect(leftovers(join(dir, 'cancel'))).toEqual([])
    })

    it.each(['.tar.gz', '.7z'])('reports every locked file and packs the rest into a %s; a move keeps its source', async (ext) => {
      const base = join(dir, 'locked', ext)
      for (const n of ['1.txt', '2.txt', '3.txt', '4.txt']) file(join(base, 'in', n), n)
      const made = join(base, `m${ext}`)
      await typed(`$locks = '2.txt', '3.txt' | ForEach-Object { [IO.File]::Open("${join(base, 'in')}\\$_", 'Open', 'Read', 'None') }`)
      try {
        const r = await failing(ps.packCmd(q(join(base, 'in')), made))
        expect(r.ok).toBe(false)
        expect(r.errors).toContain('2.txt')
        expect(r.errors).toContain('3.txt')
        expect(await tree(made)).toEqual(['in/', 'in/1.txt=1.txt', 'in/4.txt=4.txt'])
        if (ext === '.tar.gz') {
          await typed(ps.archiveCopyCmd(q(join(base, 'in')), made, true, true))
          expect(readdirSync(join(base, 'in'))).toHaveLength(4)
        }
      } finally {
        await typed('$locks | ForEach-Object Dispose')
      }
    }, 30000)

    it('starts again without files that fail halfway', async () => {
      const base = join(dir, 'halfway')
      const big = Array.from({ length: 60_000 }, () => Math.random().toString(36).slice(2, 7)).join('')
      // An entry whose data is damaged in the middle, and a file another program has locked in part.
      const zip = join(base, 'bad.zip')
      const locked = file(join(base, 'locked.txt'), big)
      await typed(ps.packCmd(q(file(join(base, 'big.txt'), big)), zip))
      const bytes = readFileSync(zip)
      bytes.fill(0xff, 100_000, 100_200)
      writeFileSync(zip, bytes)
      const good = [file(join(base, 'first.txt'), 'first'), file(join(base, 'last.txt'), 'last')]
      await typed(`$hold = [IO.File]::Open(${q(locked)}, 'Open', 'ReadWrite', 'ReadWrite'); $hold.Lock(200000, 1000)`)
      try {
        for (const ext of ['.tar', '.tar.gz', '.7z']) {
          const made = join(base, `m${ext}`)
          const r = await failing(ps.packCmd(`${q(good[0])}, ${q(join(zip, 'big.txt'))}, ${q(locked)}, ${q(good[1])}`, made))
          expect(r.ok).toBe(false)
          expect(r.errors).toContain('big.txt')
          expect(r.errors).toContain('locked.txt')
          expect(await tree(made)).toEqual(['first.txt=first', 'last.txt=last'])
        }
      } finally {
        await typed('$hold.Dispose()')
      }
      expect(leftovers(base)).toEqual([])
    }, 30000)

    it('packs a folder into an archive inside it, without the archive itself', async () => {
      const base = join(dir, 'selfish')
      file(join(base, 'x.txt'), 'x')
      const made = join(base, 'self.tar.gz')
      for (let i = 0; i < 2; i++) await typed(ps.packCmd(q(base), made, true))
      expect(await tree(made)).toEqual(['selfish/', 'selfish/x.txt=x'])
      const r = await failing(ps.packCmd(q(made), made, true))
      expect(r.errors).toMatch(/into itself/)
      expect((await failing(ps.archiveCopyCmd(q(base), made, true, true))).errors).toMatch(/into itself/)
      expect(existsSync(made)).toBe(true)
    })

    it('copies from a solid archive into a tar, and moves from one tar to another', async () => {
      const seven = save(join(dir, 'across', 'a.7z'), SOLID_7Z)
      const one = join(dir, 'across', 'one.tar.gz')
      expect((await typed(ps.archiveCopyCmd(q(join(seven, 'src')), join(dir, 'across'), false)))?.success).toBe(true)
      expect(await failing(ps.packCmd(q(join(seven, 'src')), one))).toEqual({ ok: true, errors: '' })
      const two = writeTar(join(dir, 'across', 'two.tar'), [{ name: 'z.txt', text: 'z' }])
      expect(await failing(ps.archiveCopyCmd(q(join(one, 'src', 'sub')), two, true))).toEqual({ ok: true, errors: '' })
      expect(await tree(two)).toEqual(['sub/', 'sub/b.txt=beta', 'z.txt=z'])
      expect(await tree(one)).toEqual(['src/', 'src/a.txt=alpha'])
    })

    it('refuses to change an archive under another name, and a damaged one stays as it is', async () => {
      const jar = writeTarGz(join(dir, 'other', 'app.jar'), TREE)
      const was = readFileSync(jar)
      expect((await failing(ps.archiveRemoveCmd(q(join(jar, 'src', 'a.txt'))))).errors).toMatch(/read-only/)
      expect(readFileSync(jar).equals(was)).toBe(true)

      const big = 'x'.repeat(50_000)
      const cut = join(dir, 'other', 'cut.tar')
      writeFileSync(cut, readFileSync(writeTar(join(dir, 'other', 'w.tar'), [{ name: 'a.txt', text: 'a' }, { name: 'big.txt', text: big }])).subarray(0, 20_000))
      const half = readFileSync(cut)
      expect((await failing(ps.packCmd(q(file(join(dir, 'other', 'n.txt'), 'n')), cut))).ok).toBe(false)
      expect(readFileSync(cut).equals(half)).toBe(true)
      expect(leftovers(join(dir, 'other'))).toEqual([])
    })

    it('changes an archive that is open in the viewer', async () => {
      const tar = writeTarGz(join(dir, 'viewed', 'v.tar.gz'), TREE)
      await s.request('readRange', { path: join(tar, 'src', 'a.txt'), offset: 0, length: 5 })
      expect(await failing(ps.archiveRemoveCmd(q(join(tar, 'src', 'sub'))))).toEqual({ ok: true, errors: '' })
      expect(await tree(tar)).toEqual(['src/', 'src/a.txt=alpha'])
    })
  })
})
