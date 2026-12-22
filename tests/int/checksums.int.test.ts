// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Checksums plugin (#35): create, verify and compare checksums.
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { DialogEvent, DialogPreview } from '../../src/shared/protocol'

const hash = (alg: string, text: string): string => createHash(alg).update(text).digest('hex')

describe('plugins', () => {
  usePluginSession()

  describe('Checksums (shipped)', () => {
    let copy = ''
    let base = ''
    let k = 0
    /** A fresh folder with these files (content = the value). */
    const folder = (files: Record<string, string>): string => {
      const d = join(base, `case-${++k}`)
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(d, name, '..'), { recursive: true })
        writeFileSync(join(d, name), text)
      }
      mkdirSync(d, { recursive: true })
      return d
    }
    const none = { dir: root, provider: 'FileSystem', selected: [], cursor: null }

    beforeAll(async () => {
      base = join(root, 'checksums')
      mkdirSync(base, { recursive: true })
      copy = join(userDir, 'Checksums')
      cpSync(resolve(testsDir, '../resources/plugins/Checksums'), copy, { recursive: true })
      const { def, plugins } = await reload()
      expect(plugins.find((p) => p.name === 'Checksums')).toMatchObject({ status: 'ok', source: 'user' })
      expect(def.errors.filter((e) => e.includes('Checksums'))).toEqual([])
      for (const name of ['checksums-create', 'checksums-verify', 'checksums-compare']) {
        expect(def.commands.find((c) => c.name === name)).toMatchObject({ scope: { provider: ['FileSystem'] } })
      }
      const menu = def.menu.map((m) => m.title)
      expect(menu.indexOf('Create checksum files…')).toBe(menu.indexOf('Pack…') + 1)
      expect(menu.indexOf('Verify checksums')).toBe(menu.indexOf('Create checksum files…') + 1)
      expect(def.menu.find((m) => m.title === 'Verify checksums')?.ext).toEqual(['sha256', 'md5', 'sha1', 'sha384', 'sha512'])
    }, 60000)

    afterAll(async () => {
      rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      await reload()
    }, 30000)

    it('New-ChecksumFile: one for all (folders expanded, checksum files left out) and one per file', async () => {
      const d = folder({ 'a.txt': 'hello', 'sub\\b.txt': 'b', 'old.md5': 'x', 'sub\\c.sha1': 'y' })
      const paths = ['a.txt', 'sub', 'old.md5'].map((n) => q(join(d, n))).join(', ')
      await evaluate(`New-ChecksumFile -LiteralPath ${paths} 6>$null`)
      const name = `case-${k}.sha256`
      expect(readFileSync(join(d, name), 'utf8')).toBe(`${hash('sha256', 'hello')} *a.txt\n${hash('sha256', 'b')} *sub\\b.txt\n`)
      // The name given, its checksum extension replaced by the algorithm's.
      await evaluate(`New-ChecksumFile -LiteralPath ${q(join(d, 'a.txt'))} -Algorithm MD5 -Name 'sum.sha256' 6>$null`)
      expect(readFileSync(join(d, 'sum.md5'), 'utf8')).toBe(`${hash('md5', 'hello')} *a.txt\n`)
      // One per file, next to it.
      await evaluate(`New-ChecksumFile -LiteralPath ${q(join(d, 'sub'))} -PerFile -Algorithm SHA1 6>$null`)
      expect(readFileSync(join(d, 'sub', 'b.txt.sha1'), 'utf8')).toBe(`${hash('sha1', 'b')} *b.txt\n`)
      expect(existsSync(join(d, 'sub', 'c.sha1.sha1'))).toBe(false)
      // One item: named after it. Only checksum files: refused.
      await evaluate(`New-ChecksumFile -LiteralPath ${q(join(d, 'a.txt'))} 6>$null`)
      expect(existsSync(join(d, 'a.txt.sha256'))).toBe(true)
      expect(await evaluate(`try { New-ChecksumFile -LiteralPath ${q(join(d, 'old.md5'))} } catch { $_.Exception.Message }`)).toMatch(/only checksum files/)
      expect(await evaluate(`try { New-ChecksumFile -LiteralPath ${q(join(d, 'a.txt'))} -Name 'a?b' } catch { $_.Exception.Message }`)).toMatch(/Not a valid file name/)
    }, 30000)

    it('Test-ChecksumFile: GNU and BSD lines, comments, / in names; OK, FAILED, MISSING, ERROR', async () => {
      const d = folder({ 'a.txt': 'hello', 'sub\\b.txt': 'b', 'c.txt': 'changed' })
      const sums = [
        '; a comment',
        `${hash('sha256', 'hello').toUpperCase()}  a.txt`,
        `${hash('sha256', 'b')} *sub/b.txt`,
        `SHA256 (c.txt) = ${hash('sha256', 'c')}`,
        `${hash('sha256', 'gone')}  gone.txt`,
        `${hash('md5', 'hello')}  a.txt`,
        'what is this',
        '',
      ].join('\r\n')
      const file = join(d, 'SUMS.sha256')
      writeFileSync(file, sums)
      const rows = JSON.parse(await evaluate(`ConvertTo-Json -Compress -InputObject @(Test-ChecksumFile ${q(file)} | Select-Object Status, Name, Algorithm, Path, Note)`)) as {
        Status: string
        Name: string
        Algorithm: string | null
        Path: string
        Note: string
      }[]
      expect(rows.map((r) => `${r.Status} ${r.Name} ${r.Algorithm ?? ''}`)).toEqual([
        'OK a.txt SHA256',
        'OK sub/b.txt SHA256',
        'FAILED c.txt SHA256',
        'MISSING gone.txt SHA256',
        // A .sha256 file's MD5-length line: the length decides.
        'OK a.txt MD5',
        'ERROR what is this ',
      ])
      expect(rows[1].Path).toBe(join(d, 'sub', 'b.txt'))
      expect(rows[5].Note).toBe('line 7: not a checksum line')

      // What New-ChecksumFile writes verifies.
      await evaluate(`New-ChecksumFile -LiteralPath ${q(join(d, 'a.txt'))}, ${q(join(d, 'sub'))} -Algorithm SHA512 6>$null`)
      expect(await evaluate(`(Test-ChecksumFile ${q(join(d, `case-${k}.sha512`))} | ForEach-Object { "$($_.Status) $($_.Name)" }) -join ','`)).toBe('OK a.txt,OK sub\\b.txt')
    }, 30000)

    it('Verify checksums shows the result in the list popup, failures first', async () => {
      const d = folder({ 'a.txt': 'hello', 'b.txt': 'b' })
      const file = join(d, 'x.md5')
      writeFileSync(file, `${hash('md5', 'hello')} *a.txt\n${hash('md5', 'not b')} *b.txt\n${hash('md5', 'z')} *z.txt\n`)
      const shown = waitFor(s, 'list')
      await s.request('run', { kind: 'typed', script: `Show-ChecksumVerify -LiteralPath ${q(file)}` })
      const list = await shown
      expect(list.title).toBe('x.md5  ·  1 OK, 1 failed, 1 missing')
      expect(list.format?.columns.map((c) => c.label)).toEqual(['Status', 'Name', 'Algorithm', 'Note'])
      expect(list.items.map((i) => `${i.n}=${i.p}`)).toEqual([`b.txt=${join(d, 'b.txt')}`, `z.txt=${join(d, 'z.txt')}`, `a.txt=${join(d, 'a.txt')}`])
    }, 30000)

    it('the dialog previews the checksum files and types New-ChecksumFile', async () => {
      const d = folder({ 'a.txt': 'hello', 'b.txt': 'b', 'it\u2019s.txt': 'q', 'sub\\c.txt': 'c' })
      writeFileSync(join(d, `case-${k}.sha256`), 'old')
      const all = ['a.txt', 'b.txt', 'it\u2019s.txt', 'sub'].map((n) => join(d, n))
      s.setSelection({ dir: d, provider: 'FileSystem', selected: all, cursor: all[0] }, none)
      const show = async (): Promise<DialogEvent> => {
        const ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: 'Show-ChecksumDialog' })
        return ev
      }
      let dlg = await show()
      expect(dlg).toMatchObject({ title: 'Create checksum files (4 items)', ok: 'Create', preview: true })
      expect(dlg.fields.map((f) => `${f.name}:${f.type}`)).toEqual(['Algorithm:choice', 'PerFile:bool', 'Name:text'])
      expect(dlg.fields[0].options).toEqual(['SHA256', 'MD5', 'SHA1', 'SHA512'])
      expect(dlg.fields[2].default).toBe(`case-${k}`)
      const values = { Algorithm: 'SHA256', PerFile: false, Name: `case-${k}` }
      // The listing pool loads the plugin in the background: wait until the preview works.
      let preview: DialogPreview | null = null
      for (let i = 0; i < 100 && !preview; i++) {
        preview = await s.request('dialogPreview', { dialog: dlg.id, values }).catch(() => null)
        if (!preview) await new Promise((r) => setTimeout(r, 100))
      }
      expect(preview).toMatchObject({ columns: ['Checksum file', 'Files', 'Note'], rows: [[`case-${k}.sha256`, '4', 'replaces the existing file']], states: ['warning'] })
      const perFile = await s.request('dialogPreview', { dialog: dlg.id, values: { ...values, PerFile: true, Algorithm: 'MD5' } })
      expect(perFile.rows.map((r) => r[0])).toEqual([...['a.txt', 'b.txt', 'it\u2019s.txt'].map((n) => join(d, `${n}.md5`)), join(d, 'sub', 'c.txt.md5')])
      expect(perFile.states).toEqual(['changed', 'changed', 'changed', 'changed'])

      // More than three items: $selPaths; the default name is left out.
      expect((await s.request('dialogOk', { dialog: dlg.id, values: { ...values, Algorithm: 'MD5' } }))?.success).toBe(true)
      expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe('New-ChecksumFile -LiteralPath $selPaths -Algorithm MD5')
      expect(readFileSync(join(d, `case-${k}.md5`), 'utf8').split('\n').filter(Boolean)).toHaveLength(4)

      // Up to three by name, quoted (a typographic quote is a quote to PowerShell); another name is passed.
      s.setSelection({ dir: d, provider: 'FileSystem', selected: [join(d, 'it\u2019s.txt')], cursor: null }, none)
      dlg = await show()
      expect(dlg.fields[2].default).toBe('it\u2019s.txt')
      await expect(s.request('dialogOk', { dialog: dlg.id, values: { Algorithm: 'SHA256', PerFile: false, Name: 'a|b' } })).rejects.toThrow(/Not a valid file name/)
      expect((await s.request('dialogOk', { dialog: dlg.id, values: { Algorithm: 'SHA256', PerFile: false, Name: 'mine' } }))?.success).toBe(true)
      expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe(`New-ChecksumFile -LiteralPath '${join(d, 'it\u2019\u2019s.txt')}' -Name 'mine'`)
      expect(readFileSync(join(d, 'mine.sha256'), 'utf8')).toBe(`${hash('sha256', 'q')} *it\u2019s.txt\n`)
    }, 90000)

    it('Compare-FileChecksum: two given files, the two selected, or one in each panel', async () => {
      const d = folder({ 'a.txt': 'same', 'b.txt': 'same', 'c.txt': 'other!' })
      const p = (n: string): string => join(d, n)
      expect(await evaluate(`(Compare-FileChecksum ${q(p('a.txt'))} ${q(p('b.txt'))} -PassThru).Same`)).toBe('True')
      expect(await evaluate(`$x = Compare-FileChecksum ${q(p('a.txt'))} ${q(p('c.txt'))} -Algorithm MD5 -PassThru; "$($x.Same) $($x.Algorithm) $($x.Hash -eq '${hash('md5', 'same').toUpperCase()}')"`)).toBe('False MD5 True')
      s.setSelection({ dir: d, provider: 'FileSystem', selected: [p('a.txt'), p('c.txt')], cursor: null }, none)
      expect(await evaluate('(Compare-FileChecksum -PassThru).Same')).toBe('False')
      s.setSelection({ dir: d, provider: 'FileSystem', selected: [], cursor: p('a.txt') }, { dir: d, provider: 'FileSystem', selected: [], cursor: p('b.txt') })
      expect(await evaluate('$x = Compare-FileChecksum -PassThru; "$($x.Same) $(Split-Path -Leaf $x.OtherPath)"')).toBe('True b.txt')
      expect(await evaluate('Compare-FileChecksum 6>&1 | Out-String')).toMatch(/Same content\./)
      s.setSelection({ dir: d, provider: 'FileSystem', selected: [p('a.txt'), p('b.txt'), p('c.txt')], cursor: null }, none)
      expect(await evaluate('try { Compare-FileChecksum } catch { $_.Exception.Message }')).toMatch(/select two files/)
    }, 30000)
  })
})
