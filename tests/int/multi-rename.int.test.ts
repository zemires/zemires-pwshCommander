// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): multi-rename: masks, plans, renames and undo, and the MultiRename plugin.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { DialogEvent, DialogPreview } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  // #26: Rename-PcItems, Get-PcRenamePlan, Undo-PcRename and the shipped MultiRename plugin.
  describe('multi-rename', () => {
    let k = 0
    let undoDir = ''
    /** A fresh folder with these files (content = name), and folders for names ending with \. */
    const folder = (names: string[]): string => {
      const d = join(root, `mr-${++k}`)
      mkdirSync(d, { recursive: true })
      for (const n of names) {
        if (n.endsWith('\\')) mkdirSync(join(d, n), { recursive: true })
        else {
          mkdirSync(dirname(join(d, n)), { recursive: true })
          writeFileSync(join(d, n), n)
        }
      }
      return d
    }
    const list = (d: string): string => readdirSync(d).sort().join(',')
    const paths = (d: string, names: string[]): string => names.map((n) => q(join(d, n))).join(', ')
    /** Get-PcRenamePlan's new names (or messages) in order. */
    const plan = async (d: string, names: string[], args: string, what = 'NewName'): Promise<string[]> =>
      (await evaluate(`@(Get-PcRenamePlan -LiteralPath ${paths(d, names)} ${args}).${what} -join '|'`)).split('|')

    beforeAll(async () => {
      undoDir = join(root, 'mr-undo')
      await evaluate(`$env:PWSHCMD_RENAME_UNDO_DIR = ${q(undoDir)}`)
    })

    afterAll(async () => {
      await evaluate('Remove-Item Env:\\PWSHCMD_RENAME_UNDO_DIR -ErrorAction Ignore')
    })

    it('makes names from masks: ranges, counter, dates, case switches, brackets', async () => {
      const d = folder(['abcdefghij.txt', 'b.md', 'noext'])
      const all = ['abcdefghij.txt', 'b.md', 'noext']
      expect(await plan(d, ['abcdefghij.txt'], `-NameMask '[N3]-[N2-5]-[N2,3]-[N8-]-[N-3-]-[N-5,2]-[N20-]-[P]' -ExtMask '[E1-2]'`)).toEqual([
        `c-bcde-bcd-hij-hij-fg--${basename(d)}.tx`,
      ])
      expect(await plan(d, all, `-NameMask 'img_[C]' -CounterStart 9 -CounterStep 2 -CounterDigits 3`)).toEqual(['img_009.txt', 'img_011.md', 'img_013'])
      expect(await plan(d, all, `-NameMask '[C5+10:2]_[N]'`)).toEqual(['05_abcdefghij.txt', '15_b.md', '25_noext'])
      const t = statSync(join(d, 'b.md')).mtime
      const two = (v: number): string => String(v).padStart(2, '0')
      const ymd = `${t.getFullYear()}${two(t.getMonth() + 1)}${two(t.getDate())}`
      expect(await plan(d, ['b.md'], `-NameMask '[YMD]-[hms]'`)).toEqual([`${ymd}-${two(t.getHours())}${two(t.getMinutes())}${two(t.getSeconds())}.md`])
      expect(await plan(d, ['b.md'], `-NameMask '[F]hello wORLD[n] Ab[U]cd[L]EF[[]x[]]' -ExtMask '[U][E]'`)).toEqual(['Hello World AbCDef[x].MD'])
      // An empty extension mask drops the extension.
      expect(await plan(d, ['b.md'], `-ExtMask ''`)).toEqual(['b'])
      // Broken masks name the mask and the position.
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['b.md'])} -NameMask 'a[X]' } catch { $_.Exception.Message }`)).toBe('Name mask: [X] at position 2 is unknown.')
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['b.md'])} -ExtMask '[E' } catch { $_.Exception.Message }`)).toMatch(/^Extension mask: the '\[' at position 1 is not closed/)
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['b.md'])} -NameMask '[N0-2]' } catch { $_.Exception.Message }`)).toMatch(/counts characters from 1/)
    }, 30000)

    it('searches and replaces, then changes the case', async () => {
      const d = folder(['abcdefghij.txt', 'My File-name.TXT'])
      expect(await plan(d, ['abcdefghij.txt'], `-Search 'ABC|ij' -Replace '_'`)).toEqual(['_defgh_.txt'])
      expect(await plan(d, ['abcdefghij.txt'], `-Search '^(..)(.*)\\.txt$' -Replace '$2$1.md' -Regex`)).toEqual(['cdefghijab.md'])
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['abcdefghij.txt'])} -Search '(' -Regex } catch { $_.Exception.Message }`)).toMatch(/not a valid regular expression/)
      expect(await plan(d, ['My File-name.TXT'], '-Case Title')).toEqual(['My File-Name.txt'])
      expect(await plan(d, ['My File-name.TXT'], '-Case First')).toEqual(['My file-name.txt'])
      expect(await plan(d, ['My File-name.TXT'], '-Case Lower -Search file -Replace doc')).toEqual(['my doc-name.txt'])
    }, 30000)

    it('checks names: invalid, two on one name, a name that exists and stays; all or nothing', async () => {
      const d = folder(['a.txt', 'b.txt', 'c.txt'])
      expect(await plan(d, ['a.txt'], `-NameMask 'con' -ExtMask ''`, 'Message')).toEqual(['con is a name Windows reserves for a device'])
      expect(await plan(d, ['a.txt'], `-NameMask 'x?y'`, 'Message')).toEqual(['the new name has the character ?, which Windows does not allow'])
      expect(await plan(d, ['a.txt'], `-NameMask 'x ' -ExtMask ''`, 'Status')).toEqual(['Invalid'])
      expect(await plan(d, ['a.txt', 'nope.txt'], '', 'Status')).toEqual(['Unchanged', 'Invalid'])
      expect(await plan(d, ['a.txt', 'b.txt'], `-NameMask 'x'`, 'Status')).toEqual(['Conflict', 'Conflict'])
      expect(await plan(d, ['a.txt'], `-NameMask 'c'`, 'Message')).toEqual(['c.txt already exists'])
      // The same name selected twice counts once.
      expect(await plan(d, ['a.txt', 'a.txt'], `-NameMask 'z'`)).toEqual(['z.txt'])
      // One problem: nothing is renamed.
      expect(await evaluate(`try { Rename-PcItems -LiteralPath ${paths(d, ['a.txt', 'b.txt'])} -NameMask '[N]1' -Search 'b1' -Replace 'c' } catch { $_.FullyQualifiedErrorId.Split(',')[0] }`)).toBe('PcRenameConflict')
      expect(list(d)).toBe('a.txt,b.txt,c.txt')
      // Inside a zip archive and other providers: refused.
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath 'HKCU:\\Software' } catch { $_.Exception.Message }`)).toMatch(/Registry provider use Rename-Item/)
      await evaluate(`Compress-Archive -LiteralPath ${q(join(d, 'a.txt'))} -DestinationPath ${q(join(d, 'z.zip'))}`)
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${q(join(d, 'z.zip', 'a.txt'))} } catch { $_.Exception.Message }`)).toMatch(/inside zip archives/)
    }, 30000)

    it('renames cycles, case-only names, a folder with an item inside; undoes runs one by one', async () => {
      const d = folder(['1.txt', '2.txt', '3.txt', 'Folder\\inner.TXT'])
      const content = (): string => ['1.txt', '2.txt', '3.txt'].map((n) => readFileSync(join(d, n), 'utf8')).join(',')
      // 3 → 1, 1 → 2, 2 → 3 in one run: a cycle through temporary names.
      expect(await evaluate(`(Rename-PcItems -LiteralPath ${paths(d, ['3.txt', '1.txt', '2.txt'])} -NameMask '[C]' -PassThru).Name -join ','`)).toBe('1.txt,2.txt,3.txt')
      expect(content()).toBe('3.txt,1.txt,2.txt')
      // A case-only rename of a folder and of the file inside it, in one run.
      expect(await evaluate(`(Rename-PcItems -LiteralPath ${paths(d, ['Folder\\inner.TXT', 'Folder'])} -Case Upper -PassThru).FullName -join ','`)).toBe(
        `${join(d, 'FOLDER', 'INNER.TXT')},${join(d, 'FOLDER')}`,
      )
      expect(readdirSync(d).sort()).toEqual(['1.txt', '2.txt', '3.txt', 'FOLDER'])
      expect(readdirSync(join(d, 'FOLDER'))).toEqual(['INNER.TXT'])
      expect(await evaluate(`(Undo-PcRename -List | ForEach-Object Count) -join ','`)).toBe('2,3')
      await evaluate('Undo-PcRename')
      expect(readdirSync(d).sort()).toEqual(['1.txt', '2.txt', '3.txt', 'Folder'])
      expect(readdirSync(join(d, 'Folder'))).toEqual(['inner.TXT'])
      await evaluate('Undo-PcRename')
      expect(content()).toBe('1.txt,2.txt,3.txt')
      expect(await evaluate('Undo-PcRename 3>&1')).toMatch(/Nothing to undo/)
      // -WhatIf changes nothing and records nothing.
      await evaluate(`Rename-PcItems -LiteralPath ${paths(d, ['1.txt'])} -NameMask z -WhatIf`)
      expect(list(d)).toBe('1.txt,2.txt,3.txt,Folder')
      expect(await evaluate('@(Undo-PcRename -List).Count')).toBe('0')
    }, 30000)

    it('puts back what it renamed when a file is in use, and refuses an undo whose names are taken', async () => {
      const d = folder(['a.txt', 'b.txt', 'c.txt'])
      const r = await evaluate(
        `$fs = [IO.File]::Open(${q(join(d, 'c.txt'))}, 'Open', 'Read', 'None'); try { Rename-PcItems -LiteralPath ${paths(d, ['a.txt', 'b.txt', 'c.txt'])} -NameMask 'r[N]' } catch { $_.FullyQualifiedErrorId.Split(',')[0]; $_.Exception.Message } finally { $fs.Dispose() }`,
      )
      expect(r).toMatch(/^PcRenameFailed\r?\nRenaming failed: .*The renames done before it were undone\.$/s)
      expect(list(d)).toBe('a.txt,b.txt,c.txt')
      await evaluate(`Rename-PcItems -LiteralPath ${paths(d, ['a.txt'])} -NameMask x`)
      writeFileSync(join(d, 'a.txt'), 'new')
      expect(await evaluate(`try { Undo-PcRename } catch { $_.Exception.Message }`)).toMatch(/cannot be renamed back.*a\.txt already exists/)
      expect(list(d)).toBe('a.txt,b.txt,c.txt,x.txt')
      rmSync(join(d, 'a.txt'))
      await evaluate('Undo-PcRename')
      expect(list(d)).toBe('a.txt,b.txt,c.txt')
    }, 30000)

    it('MultiRename (shipped): Ctrl+M opens a dialog that previews and types Rename-PcItems', async () => {
      const copy = join(userDir, 'MultiRename')
      cpSync(resolve(testsDir, '../resources/plugins/MultiRename'), copy, { recursive: true })
      const d = folder(['d.txt', 'a.txt', 'c.txt', 'b.txt', 'it\u2019s.txt'])
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'MultiRename')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('MultiRename'))).toEqual([])
        expect(def.keys.find((x) => x.chord === 'Ctrl+M')).toMatchObject({ action: 'multirename', scope: { provider: ['FileSystem'] } })
        expect(def.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['multirename', 'multirename-undo']))
        const menu = def.menu.map((m) => m.title)
        expect(menu.indexOf('Multi-rename…')).toBe(menu.indexOf('Rename') + 1)
        const bar = (def.toolbar ?? []).map((t) => t.title)
        expect(bar.indexOf('Multi-rename…')).toBe(bar.indexOf('Unpack') + 1)
        expect(def.toolbar?.find((t) => t.title === 'Multi-rename…')).toMatchObject({ action: 'multirename', icon: 'rename' })

        // The panel's order is the counter's: d, a, c, b as selected there.
        const order = ['d.txt', 'a.txt', 'c.txt', 'b.txt']
        s.setSelection({ dir: d, provider: 'FileSystem', selected: order.map((n) => join(d, n)), cursor: join(d, 'd.txt') }, { dir: root, provider: 'FileSystem', selected: [], cursor: null })
        const show = async (): Promise<DialogEvent> => {
          const ev = waitFor(s, 'dialog')
          await s.request('run', { kind: 'silent', script: 'Show-PcMultiRename' })
          return ev
        }
        let dlg = await show()
        expect(dlg).toMatchObject({ title: 'Multi-rename (4 items)', ok: 'Rename', preview: true })
        expect(dlg.fields.map((f) => `${f.name}:${f.type}${f.inline ? ':inline' : ''}`)).toEqual([
          'NameMask:text',
          'ExtMask:text',
          'Search:text',
          'Replace:text:inline',
          'Regex:bool',
          'Case:choice:inline',
          'CounterStart:number',
          'CounterStep:number:inline',
          'CounterDigits:number:inline',
        ])
        expect(dlg.fields[0].insert?.map((x) => x.text)).toContain('[C]')
        const values = { NameMask: 'f_[C]', ExtMask: '[E]', Search: '', Replace: '', Regex: false, Case: 'Keep', CounterStart: 1, CounterStep: 1, CounterDigits: 2 }
        // The listing pool loads the plugin in the background: wait until the preview works.
        let preview: DialogPreview | null = null
        for (let i = 0; i < 100 && !preview; i++) {
          preview = await s.request('dialogPreview', { dialog: dlg.id, values }).catch(() => null)
          if (!preview) await new Promise((r) => setTimeout(r, 100))
        }
        expect(preview).toEqual({
          columns: ['Name', 'New name', 'Note'],
          rows: [
            ['d.txt', 'f_01.txt', ''],
            ['a.txt', 'f_02.txt', ''],
            ['c.txt', 'f_03.txt', ''],
            ['b.txt', 'f_04.txt', ''],
          ],
          more: false,
          states: ['changed', 'changed', 'changed', 'changed'],
        })
        // Problems show red with the reason, and OK refuses while they remain.
        const clash = { ...values, NameMask: 'same' }
        const bad = await s.request('dialogPreview', { dialog: dlg.id, values: clash })
        expect(bad.states).toEqual(['error', 'error', 'error', 'error'])
        expect(bad.rows[0][2]).toBe('a.txt gets the same name')
        await expect(s.request('dialogOk', { dialog: dlg.id, values: clash })).rejects.toThrow(/4 of 4 items cannot be renamed/)
        await expect(s.request('dialogOk', { dialog: dlg.id, values: { ...values, NameMask: '[N]' } })).rejects.toThrow(/Nothing to rename/)
        const unchanged = await s.request('dialogPreview', { dialog: dlg.id, values: { ...values, NameMask: '[N]', Search: 'a', Replace: 'A' } })
        expect(unchanged.states).toEqual(['muted', 'changed', 'muted', 'muted'])

        // OK types one line with only what differs from the defaults; more than three items as $selPaths.
        expect((await s.request('dialogOk', { dialog: dlg.id, values }))?.success).toBe(true)
        expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe("Rename-PcItems -LiteralPath $selPaths -NameMask 'f_[C]' -CounterDigits 2")
        expect(list(d)).toBe('f_01.txt,f_02.txt,f_03.txt,f_04.txt,it\u2019s.txt')
        expect(readFileSync(join(d, 'f_01.txt'), 'utf8')).toBe('d.txt')

        // Up to three items by name, quoted (a typographic quote is a quote to PowerShell).
        s.setSelection({ dir: d, provider: 'FileSystem', selected: [join(d, 'it\u2019s.txt')], cursor: null }, { dir: root, provider: 'FileSystem', selected: [], cursor: null })
        dlg = await show()
        expect(dlg.title).toBe('Multi-rename (1 item)')
        expect((await s.request('dialogOk', { dialog: dlg.id, values: { ...values, NameMask: '[N]_x', Search: 's', Replace: 'S', Case: 'Upper' } }))?.success).toBe(true)
        // No [C] in the masks: the counter's options are left out.
        expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe(
          `Rename-PcItems -LiteralPath '${join(d, 'it\u2019\u2019s.txt')}' -NameMask '[N]_x' -Search 's' -Replace 'S' -Case Upper`,
        )
        expect(list(d)).toBe(['IT\u2019S_X.TXT', 'f_01.txt', 'f_02.txt', 'f_03.txt', 'f_04.txt'].sort().join(','))

        // Undo last rename: the command types Undo-PcRename.
        await s.request('run', { kind: 'typed', script: 'Undo-PcRename' })
        expect(list(d)).toBe(['f_01.txt', 'f_02.txt', 'f_03.txt', 'f_04.txt', 'it\u2019s.txt'].sort().join(','))
      } finally {
        rmSync(copy, { recursive: true, force: true })
        await reload()
      }
    }, 90000)
  })
})
