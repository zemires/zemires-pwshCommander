// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Processes plugin and Get-PcProcess.
import { cpSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, sessionPid, userDir, usePluginSession } from './pluginSession'
import type { DialogPreview, Listing } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  describe('documented sample plugin', () => {
    describe('Processes (shipped)', () => {
      const started: number[] = []
      /** Starts a hidden process from the session (its parent); returns its id. */
      const start = async (file: string, args: string[]): Promise<number> => {
        const id = Number(await evaluate(`(Start-Process ${q(file)} -ArgumentList ${args.map(q).join(', ')} -WindowStyle Hidden -PassThru).Id`))
        expect(id).toBeGreaterThan(0)
        started.push(id)
        // Listings use a shared snapshot up to 0.5 s old: let the next one see the new process.
        await new Promise((r) => setTimeout(r, 600))
        return id
      }
      const alive = async (id: number): Promise<boolean> => (await evaluate(`[bool](Get-Process -Id ${id} -ErrorAction Ignore)`)) === 'True'
      const sleeper = (): Promise<number> => start('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep 120'])
      let copy = ''

      beforeAll(async () => {
        copy = join(userDir, 'Processes')
        cpSync(resolve(testsDir, '../resources/plugins/Processes'), copy, { recursive: true })
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Processes')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Processes'))).toEqual([])
        // The pool is replaced in the background: wait until it has the drive.
        for (let i = 0; i < 50; i++) {
          if (await s.request('list', { path: 'Proc:\\' }).then(() => true, () => false)) break
          await new Promise((r) => setTimeout(r, 200))
        }
      }, 60000)

      afterAll(async () => {
        if (started.length) await s.request('run', { kind: 'silent', script: `Stop-Process -Id ${started.join(', ')} -Force -ErrorAction Ignore` })
        rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        await reload()
      }, 30000)

      it('Get-PcProcess: one snapshot with parents, CPU, memory, user, path and the command line', async () => {
        const child = await sleeper()
        const p = JSON.parse(
          await evaluate(`Get-PcProcess -Id ${child} -Detail | Select-Object Id, ParentId, Name, ImageName, Path, User, WorkingSet, Threads, CommandLine, @{ n = 'Start'; e = { [bool]$_.StartTime } } | ConvertTo-Json -Compress`),
        ) as Record<string, unknown>
        expect(p).toMatchObject({ Id: child, ParentId: sessionPid, Name: 'pwsh', ImageName: 'pwsh.exe', Start: true })
        expect(p.Path).toMatch(/pwsh\.exe$/i)
        expect(p.User).toMatch(/\\/)
        expect(p.WorkingSet).toBeGreaterThan(0)
        expect(p.CommandLine).toMatch(/Start-Sleep 120/)
        expect(await evaluate(`@(Get-PcProcess -ChildOf ${sessionPid}).Id -contains ${child}`)).toBe('True')
        expect(await evaluate("@(Get-PcProcess -ChildOf 0).Id -contains 4; @(Get-PcProcess -Name 'pwsh*').Count -ge 2")).toBe('True\r\nTrue')
        // CPU % is a delta between snapshots; a second one within 500 ms is the same snapshot.
        const cpu = await evaluate('$null = Get-PcProcess; Start-Sleep -Milliseconds 600; $p = Get-PcProcess -Id $PID; $null -ne $p.Cpu -and $p.Cpu -ge 0 -and $p.Cpu -le 100')
        expect(cpu).toBe('True')
        const ms = Number(await evaluate('Start-Sleep -Milliseconds 600; (Measure-Command { Get-PcProcess }).TotalMilliseconds'))
        expect(ms).toBeLessThan(500)
        expect(await evaluate('try { Get-PcProcess -Id 999999999 -ErrorAction Stop } catch { $_.FullyQualifiedErrorId }')).toMatch(/^NoProcessFoundForGivenId/)
      }, 30000)

      it('lists the tree by parent, resolving a path by its last process', async () => {
        const child = await sleeper()
        const root = (await s.request('list', { path: 'Proc:\\' })) as Listing
        expect(root.items.find((i) => i.n === 'System (4)')).toMatchObject({ d: true })
        expect(root.pcDrive).toEqual({ name: 'Proc', ops: ['remove'], refresh: 2000 })
        expect(root.columns?.map((c) => c.name)).toEqual(['CPU %', 'User', 'Path'])
        // The session's own folder, wherever it is in the tree: its last part is what counts.
        const mine = (await s.request('list', { path: `Proc:\\x\\pwsh (${sessionPid})` })) as Listing
        // (A hidden console process has a conhost child: it may well be a folder itself.)
        const entry = mine.items.find((i) => i.n === `pwsh (${child})`)
        expect(entry).toBeDefined()
        expect(entry!.s).toBeGreaterThan(0)
        expect(entry!.m).toBeGreaterThan(0)
        const cols = mine.columns!.map((c) => c.name)
        expect(entry!.c?.[cols.indexOf('Path')]).toMatch(/pwsh\.exe$/i)
        // The session has a child: a folder with a size (its memory), in its parent's listing.
        const parent = await evaluate(`$p = Get-PcProcess -Id (Get-PcProcess -Id $PID).ParentId -ErrorAction Ignore; if ($p) { "Proc:\\$($p.Name) ($($p.Id))" } else { 'Proc:\\' }`)
        const up = (await s.request('list', { path: parent })) as Listing
        const self = up.items.find((i) => i.n === `pwsh (${sessionPid})`)
        expect(self).toMatchObject({ d: true })
        expect(self!.s).toBeGreaterThan(0)
        // A name that does not match the process (a reused id): no such folder, as for a process that exited.
        await expect(s.request('list', { path: `Proc:\\notpwsh (${sessionPid})` })).rejects.toThrow(/does not exist/)
        expect(await evaluate(`Test-Path -LiteralPath 'Proc:\\notpwsh (${child})'; Test-Path -LiteralPath 'Proc:\\pwsh (${child})'`)).toBe('False\r\nTrue')
        // Format view and F3 (the item's properties, its list view).
        const fmt = (await s.request('list', { path: `Proc:\\pwsh (${sessionPid})`, format: true })) as Listing
        expect(fmt.format?.columns.map((c) => c.label)).toEqual(['Name', 'PID', 'CPU %', 'Memory (MB)', 'Private (MB)', 'Threads', 'User', 'Started', 'Path'])
        const head = (await s.request('read', { path: `Proc:\\pwsh (${child})`, max: 65536 })) as { text: string; binary: boolean }
        expect(head.binary).toBe(false)
        expect(head.text).toMatch(/Process id\s*: \d+/)
        expect(head.text).toMatch(/Command line\s*: [\s\S]*Start-Sleep 120/) // (Format-List wraps long values)
      }, 30000)

      it('lists every process flat in Proc:\\All, where they resolve and kill like in the tree', async () => {
        const child = await sleeper()
        const root = (await s.request('list', { path: 'Proc:\\' })) as Listing
        expect(root.items.find((i) => i.n === 'All')).toMatchObject({ d: true })
        const all = (await s.request('list', { path: 'Proc:\\All' })) as Listing
        expect(all.items.length).toBeGreaterThan(root.items.length)
        expect(all.items.every((i) => !i.d)).toBe(true)
        // The session has a child, yet here it is no folder.
        expect(all.items.find((i) => i.n === `pwsh (${sessionPid})`)).toMatchObject({ d: false })
        expect(all.items.find((i) => i.n === 'System (4)')).toBeDefined()
        expect(all.columns?.map((c) => c.name)).toEqual(['CPU %', 'User', 'Path'])
        expect(await evaluate(`(Get-Item -LiteralPath 'Proc:\\All\\pwsh (${sessionPid})').PSIsContainer; (Get-ProcessItem 'Proc:\\All').Count`)).toBe('False\r\n0')
        expect(await evaluate("try { Remove-Item -LiteralPath 'Proc:\\All' -Recurse -Force -ErrorAction Stop } catch { $_.Exception.Message }")).toMatch(/cannot be removed/)
        await s.request('run', { kind: 'silent', script: `Remove-Item -LiteralPath 'Proc:\\All\\pwsh (${child})' -Recurse -Force` })
        expect(await alive(child)).toBe(false)
      }, 30000)

      it('kills with Remove-Item and through its dialog, with and without the child processes', async () => {
        const one = await sleeper()
        // -Recurse: its conhost child makes it a folder, and Remove-Item would ask first.
        await s.request('run', { kind: 'silent', script: `Remove-Item -LiteralPath 'Proc:\\pwsh (${one})' -Recurse -Force` })
        expect(await alive(one)).toBe(false)

        const two = await sleeper()
        let ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-ProcessKillDialog 'Proc:\\pwsh (${two})'` })
        let d = await ev
        expect(d).toMatchObject({ title: 'Kill pwsh (' + two + ')', ok: 'Kill', preview: true })
        expect(d.fields.map((f) => `${f.name}:${f.type}`)).toEqual(['Tree:bool'])
        const preview = (await s.request('dialogPreview', { dialog: d.id, values: { Tree: false } })) as DialogPreview
        expect(preview.columns).toEqual(['Name', 'PID', 'User', 'Path'])
        // Without Tree: only the process itself, not its conhost.
        expect(preview.rows.map((r) => r.slice(0, 2))).toEqual([['pwsh', String(two)]])
        expect((await s.request('dialogOk', { dialog: d.id, values: { Tree: false } }))?.success).toBe(true)
        expect(await alive(two)).toBe(false)

        // cmd running ping: a parent with a child.
        const cmd = await start('cmd.exe', ['/c', 'ping -n 120 127.0.0.1 >nul'])
        let ping = 0
        for (let i = 0; i < 50 && !ping; i++) {
          ping = Number(await evaluate(`@(Get-PcProcess -ChildOf ${cmd} | Where-Object Name -eq 'PING')[0].Id`)) || 0
          if (!ping) await new Promise((r) => setTimeout(r, 100))
        }
        expect(ping).toBeGreaterThan(0)
        ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-ProcessKillDialog 'Proc:\\cmd (${cmd})' -Tree` })
        d = await ev
        const tree = (await s.request('dialogPreview', { dialog: d.id, values: { Tree: true } })) as DialogPreview
        // The parent first, its children indented (conhost too, for a hidden console).
        expect(tree.rows[0].slice(0, 2)).toEqual(['cmd', String(cmd)])
        expect(tree.rows.map((r) => r.slice(0, 2))).toContainEqual(['  PING', String(ping)])
        expect((await s.request('dialogOk', { dialog: d.id, values: { Tree: true } }))?.success).toBe(true)
        expect([await alive(cmd), await alive(ping)]).toEqual([false, false])
      }, 60000)

      it('sets the priority, shows the executable in the other panel, and refuses properties of a non-file', async () => {
        const child = await sleeper()
        const ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-ProcessPriorityDialog 'Proc:\\pwsh (${child})'` })
        const d = await ev
        // The default is the process's priority now: a child inherits ours (CI runners run below normal).
        const now = await evaluate(`(Get-Process -Id ${child}).PriorityClass`)
        expect(d.fields).toEqual([expect.objectContaining({ name: 'Priority', type: 'choice', default: now })])
        const want = now === 'Idle' ? 'BelowNormal' : 'Idle'
        expect((await s.request('dialogOk', { dialog: d.id, values: { Priority: want } }))?.success).toBe(true)
        expect(await evaluate(`(Get-Process -Id ${child}).PriorityClass`)).toBe(want)

        const exe = await evaluate(`(Get-PcProcess -Id ${child}).Path`)
        s.setSelection(
          { dir: `Proc:\\pwsh (${sessionPid})`, provider: 'PcScript', selected: [], cursor: `Proc:\\pwsh (${sessionPid})\\pwsh (${child})` },
          { dir: root, provider: 'FileSystem', selected: [], cursor: null },
        )
        const sel = waitFor(s, 'select')
        await s.request('run', { kind: 'typed', script: 'Show-ProcessFile $selPaths' })
        expect(await sel).toMatchObject({ side: 'other', dir: dirname(exe), names: ['pwsh.exe'] })

        expect(await evaluate("try { Show-PcProperties -LiteralPath 'Proc:\\' -ErrorAction Stop } catch { $_.Exception.Message }")).toMatch(/not a file or folder on disk/)
      }, 30000)
    })
  })
})
