// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped DirSync plugin: Compare-PcFolder, Sync-PcFolder and the compare list.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { DialogPreview } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  describe('documented sample plugin', () => {
    describe('DirSync (shipped)', () => {
      let copy = ''
      let base = ''
      let k = 0
      const old = new Date(Date.now() - 3 * 3600_000)

      /** Two folders: same.txt (equal), left.txt, right.txt, newer.txt (newer left), diff.txt (same time, other size), sub\deep\f.txt (left only). */
      const pair = (): { l: string; r: string } => {
        const d = join(base, `case-${++k}`)
        const l = join(d, 'L')
        const r = join(d, 'R')
        mkdirSync(join(l, 'sub', 'deep'), { recursive: true })
        mkdirSync(r, { recursive: true })
        const at = new Date(Date.now() - 3600_000)
        const put = (path: string, text: string, time = at): void => {
          writeFileSync(path, text)
          utimesSync(path, time, time)
        }
        put(join(l, 'same.txt'), 'same')
        put(join(r, 'same.txt'), 'same')
        put(join(l, 'left.txt'), 'l')
        put(join(r, 'right.txt'), 'r')
        put(join(l, 'newer.txt'), 'new')
        put(join(r, 'newer.txt'), 'old', old)
        put(join(l, 'diff.txt'), 'aaa')
        put(join(r, 'diff.txt'), 'bbbb')
        put(join(l, 'sub', 'deep', 'f.txt'), 'f')
        return { l, r }
      }
      interface Row {
        Path: string
        Status: string
        Action: string
        IsFolder: boolean
      }
      const compare = async (args: string): Promise<Row[]> =>
        JSON.parse(await evaluate(`ConvertTo-Json -Compress -InputObject @(Compare-PcFolder ${args} | Select-Object Path, Status, Action, IsFolder)`)) as Row[]
      const statuses = (rows: Row[]): string[] => rows.map((r) => `${r.Path}:${r.Status}:${r.Action}`)

      beforeAll(async () => {
        base = join(root, 'dirsync')
        mkdirSync(base, { recursive: true })
        copy = join(userDir, 'DirSync')
        cpSync(resolve(testsDir, '../resources/plugins/DirSync'), copy, { recursive: true })
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'DirSync')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('DirSync'))).toEqual([])
        expect(def.commands.map((c) => c.name)).toContain('dirsync-compare')
      }, 60000)

      afterAll(async () => {
        rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        await reload()
      }, 30000)

      it('Get-PcFileHash hashes like Get-FileHash', async () => {
        const f = join(base, 'hash.bin')
        writeFileSync(f, Buffer.alloc(3 * 2 ** 20 + 17, 5))
        for (const alg of ['SHA256', 'SHA1', 'MD5']) {
          expect(await evaluate(`(Get-PcFileHash -LiteralPath ${q(f)} -Algorithm ${alg}).Hash -eq (Get-FileHash -LiteralPath ${q(f)} -Algorithm ${alg}).Hash`)).toBe('True')
        }
        expect(await evaluate(`$h = Get-ChildItem -LiteralPath ${q(base)} -Filter hash.bin | Get-PcFileHash; "$($h.Algorithm) $($h.Length) $($h.Path -eq ${q(f)})"`)).toBe(`SHA256 ${3 * 2 ** 20 + 17} True`)
        expect(await evaluate(`try { Get-PcFileHash -LiteralPath ${q(base)} -ErrorAction Stop } catch { $_.Exception.Message }`)).toMatch(/Not a file/)
      }, 30000)

      it('Compare-PcFolder: statuses, suggested actions by mode, content, masks and depth', async () => {
        const { l, r } = pair()
        expect(statuses(await compare(`${q(l)} ${q(r)} -IncludeEqual`))).toEqual([
          'diff.txt:Differs:Skip',
          'left.txt:LeftOnly:ToRight',
          'newer.txt:LeftNewer:ToRight',
          'right.txt:RightOnly:ToLeft',
          'same.txt:Equal:None',
          'sub:LeftOnly:ToRight',
        ])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Mode ToRight -Mirror`))).toEqual([
          'diff.txt:Differs:ToRight',
          'left.txt:LeftOnly:ToRight',
          'newer.txt:LeftNewer:ToRight',
          'right.txt:RightOnly:DeleteRight',
          'sub:LeftOnly:ToRight',
        ])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Mode ToLeft`))).toEqual([
          'diff.txt:Differs:ToLeft',
          'left.txt:LeftOnly:Skip',
          'newer.txt:LeftNewer:Skip',
          'right.txt:RightOnly:ToLeft',
          'sub:LeftOnly:Skip',
        ])
        // Same size and time, other bytes: equal without -Content, different with it.
        writeFileSync(join(r, 'same.txt'), 'SAME')
        const t = statSync(join(l, 'same.txt')).mtime
        utimesSync(join(r, 'same.txt'), t, t)
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name same`))).toEqual([])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name same -Content`))).toEqual(['same.txt:Differs:Skip'])
        // Masks pick files inside a one-sided folder (each listed); -Depth 0 leaves folders out.
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name 'f.*'`))).toEqual(['sub\\deep\\f.txt:LeftOnly:ToRight'])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Depth 0 -Exclude diff*, same*`))).toEqual([
          'left.txt:LeftOnly:ToRight',
          'newer.txt:LeftNewer:ToRight',
          'right.txt:RightOnly:ToLeft',
        ])
        // An hour apart within the tolerance: equal with -IgnoreHourShift.
        const n = statSync(join(l, 'newer.txt')).mtime
        writeFileSync(join(r, 'newer.txt'), 'new')
        utimesSync(join(r, 'newer.txt'), new Date(n.getTime() - 3600_000), new Date(n.getTime() - 3600_000))
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name newer -IgnoreHourShift`))).toEqual([])
        expect(await evaluate(`try { Compare-PcFolder ${q(l)} ${q(join(l, 'sub'))} -ErrorAction Stop } catch { $_.Exception.Message }`)).toMatch(/two separate folders/)
      }, 30000)

      it('Sync-PcFolder copies, deletes only with -Delete (to the Recycle Bin), and skips what changed since the compare', async () => {
        const { l, r } = pair()
        const read = (p: string): string => readFileSync(p, 'utf8')
        writeFileSync(join(r, 'extra.txt'), 'x')
        await evaluate(`$global:pcSync = @(Compare-PcFolder ${q(l)} ${q(r)} -Mode ToRight -Mirror)`)
        // Changed after the compare: left alone, with a warning.
        writeFileSync(join(l, 'left.txt'), 'changed')
        const summary = await evaluate(`$s = $pcSync | Sync-PcFolder -WarningVariable w 3>$null; "$($s.Copied)/$($s.ToCopy) $($s.Deleted)/$($s.ToDelete) $($s.Changed) $($w -join '|')"`)
        expect(summary).toBe('3/3 0/0 1 Skipped, changed since the compare: left.txt|2 items marked for deletion were left alone (use -Delete).')
        expect(read(join(r, 'newer.txt'))).toBe('new')
        expect(read(join(r, 'diff.txt'))).toBe('aaa')
        expect(read(join(r, 'sub', 'deep', 'f.txt'))).toBe('f')
        expect(existsSync(join(r, 'left.txt'))).toBe(false)
        expect(existsSync(join(r, 'extra.txt'))).toBe(true)
        // Copied files keep their time: a new compare finds them equal.
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name newer, diff`))).toEqual([])
        const del = await evaluate(`$s = $pcSync | Where-Object Action -like 'Delete*' | Sync-PcFolder -Delete; "$($s.Deleted)/$($s.ToDelete)"`)
        expect(del).toBe('2/2')
        expect(existsSync(join(r, 'extra.txt'))).toBe(false)
        expect(existsSync(join(r, 'right.txt'))).toBe(false)
      }, 30000)

      it('the dialog compares; the list shows the differences, its keys change actions in place; F9 synchronizes', async () => {
        const { l, r } = pair()
        let ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-DirCompareDialog ${q(l)} ${q(r)}` })
        const d = await ev
        expect(d).toMatchObject({ title: 'Compare and synchronize folders', ok: 'Compare' })
        expect(d.fields.map((f) => f.name)).toEqual(['Left', 'Right', 'Mode', 'Mirror', 'Subfolders', 'Mask', 'Content', 'Tolerance', 'IgnoreHourShift'])
        let shown = waitFor(s, 'list')
        const values = { Left: l, Right: r, Mode: 'Both ways', Mirror: false, Subfolders: true, Mask: '* | zzz*', Content: false, Tolerance: 2, IgnoreHourShift: false }
        expect((await s.request('dialogOk', { dialog: d.id, values }))?.success).toBe(true)
        expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe(`Compare-DirSync ${q(l)} ${q(r)} -Mode TwoWay -Exclude 'zzz*'`)
        let list = await shown
        expect(list.id).toBe('dirsync')
        expect(list.title).toContain('5 differences')
        expect(list.format?.columns.map((c) => c.label)).toEqual(['Action', 'Status', 'Path', 'Left size', 'Left date', 'Right size', 'Right date', 'Note'])
        expect(list.actions?.map((a) => a.chord)).toEqual(['Ctrl+Right', 'Ctrl+Left', 'Ctrl+K', 'Ctrl+Del', 'Ctrl+Z', 'Ctrl+E', 'Ctrl+R', 'F9'])
        const byName = (n: string): string => list.items.find((i) => i.n === n)!.p
        expect(byName('right.txt')).toBe(join(r, 'right.txt'))
        expect(byName('newer.txt')).toBe(join(l, 'newer.txt'))
        // The list's selection: newer.txt goes right to left instead, and right.txt cannot go right.
        s.setSelection({ dir: l, provider: 'FileSystem', selected: [byName('newer.txt'), byName('right.txt')], cursor: null }, { dir: r, provider: 'FileSystem', selected: [], cursor: null })
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: list.actions!.find((a) => a.chord === 'Ctrl+Left')!.script! })
        list = await shown
        expect(list.id).toBe('dirsync')
        const action = (path: string): Promise<string> => evaluate(`($DirSync.Items | Where-Object Path -eq ${q(path)}).Action`)
        expect(await action('newer.txt')).toBe('ToLeft')
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: 'Set-DirSyncAction ToRight $selPaths 3>$null' })
        await shown
        expect(await action('right.txt')).toBe('ToLeft')
        expect(await action('newer.txt')).toBe('ToRight')
        // Delete works on one-sided items only; Ctrl+Z goes back to the suggestion.
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: `Set-DirSyncAction Delete ${q(join(r, 'right.txt'))}` })
        await shown
        expect(await action('right.txt')).toBe('DeleteRight')
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: `Set-DirSyncAction Delete ${q(join(l, 'diff.txt'))} 3>$null` })
        await shown
        expect(await action('diff.txt')).toBe('Skip')
        // Equal files show on request.
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: 'Switch-DirSyncEqual' })
        expect((await shown).items.map((i) => i.n)).toContain('same.txt')

        // F9: what will happen; deletions only when checked; OK types Sync-DirSync, which compares again.
        ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: 'Show-DirSyncDialog' })
        const sd = await ev
        expect(sd).toMatchObject({ ok: 'Synchronize', job: true, preview: true })
        expect(sd.fields[0]).toMatchObject({ name: 'Delete', type: 'bool' })
        const preview = (await s.request('dialogPreview', { dialog: sd.id, values: { Delete: false } })) as DialogPreview
        expect(preview.columns).toEqual(['Action', 'Path', 'Size'])
        expect(preview.rows.map((row) => row.join(' '))).toEqual(['→ left.txt 1', '→ newer.txt 3', 'kept right.txt 1', '→ sub\\ '])
        shown = waitFor(s, 'list')
        expect((await s.request('dialogOk', { dialog: sd.id, values: { Delete: false } }))?.success).toBe(true)
        list = await shown
        expect(readFileSync(join(r, 'newer.txt'), 'utf8')).toBe('new')
        expect(readFileSync(join(r, 'sub', 'deep', 'f.txt'), 'utf8')).toBe('f')
        expect(existsSync(join(r, 'right.txt'))).toBe(true)
        // What is left: diff.txt (skipped) and right.txt (kept), suggested again by the new compare.
        expect(statuses(await compare(`${q(l)} ${q(r)} -Exclude same*`))).toEqual(['diff.txt:Differs:Skip', 'right.txt:RightOnly:ToLeft'])
      }, 60000)

      it('Start-PcJob Sync runs the sync as a job', async () => {
        const { l, r } = pair()
        await evaluate(`$global:pcSync = @(Compare-PcFolder ${q(l)} ${q(r)} -Mode ToRight -Mirror)`)
        expect((await s.request('run', { kind: 'typed', script: 'Start-PcJob Sync -InputObject $pcSync -Delete | Out-Null' }))?.success).toBe(true)
        expect(await evaluate("$j = Get-Job -Name 'Sync 5 items' | Select-Object -Last 1; $null = $j | Wait-Job -Timeout 30; $j.State")).toBe('Completed')
        expect(readFileSync(join(r, 'left.txt'), 'utf8')).toBe('l')
        expect(existsSync(join(r, 'right.txt'))).toBe(false)
        expect(await evaluate("try { Start-PcJob Sync } catch { $_.Exception.Message }")).toMatch(/needs the items/)
      }, 60000)
    })
  })
})
