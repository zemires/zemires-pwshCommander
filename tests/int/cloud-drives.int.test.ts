// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped CloudDrives plugin and the Cloud Files cmdlets.
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { DriveInfo, Listing } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  describe('documented sample plugin', () => {
    describe('CloudDrives (shipped)', () => {
      // A cloud folder through PWSHCMD_CLOUD_ROOTS: NTFS keeps the pinned/unpinned attributes on any file, so the
      // cmdlets and the plugin work on it like on a OneDrive folder (the recall attributes only a provider sets are
      // covered by CloudFiles.StateOf below).
      let copy = ''
      let cloud = ''
      let outside = ''
      const PINNED = 0x80000
      const UNPINNED = 0x100000
      const attrs = async (path: string): Promise<number> => Number(await evaluate(`[int][IO.File]::GetAttributes(${q(path)})`))
      const state = async (path: string): Promise<string> => evaluate(`(Get-PcCloudState -LiteralPath ${q(path)}).State`)
      /** The Cloud column: headed and filled with symbols (\u2601 online-only, \u2713 available, \u25CF always keep). */
      const CLOUD = '\u2601'

      beforeAll(async () => {
        cloud = join(root, 'cloud', 'Test Cloud')
        outside = join(root, 'cloud-outside')
        mkdirSync(join(cloud, 'Photos', 'deep'), { recursive: true })
        mkdirSync(outside, { recursive: true })
        writeFileSync(join(cloud, 'a.txt'), 'a')
        writeFileSync(join(cloud, 'Photos', 'p.jpg'), 'p')
        writeFileSync(join(cloud, 'Photos', 'deep', 'q.jpg'), 'q')
        writeFileSync(join(outside, 'o.txt'), 'o')
        await evaluate(`$env:PWSHCMD_CLOUD_ROOTS = ${q(`TestCloud|Test Cloud|${cloud}`)}`)
        copy = join(userDir, 'CloudDrives')
        cpSync(resolve(testsDir, '../resources/plugins/CloudDrives'), copy, { recursive: true })
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'CloudDrives')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('CloudDrives'))).toEqual([])
        // The pool is replaced in the background: wait until its listings have the column.
        for (let i = 0; i < 50; i++) {
          const l = (await s.request('list', { path: cloud }).catch(() => null)) as Listing | null
          if (l?.columns?.some((c) => c.name === CLOUD) && l.items.some((it) => it.c?.some(Boolean))) break
          await new Promise((r) => setTimeout(r, 200))
        }
      }, 60000)

      afterAll(async () => {
        await evaluate("Remove-Item Env:PWSHCMD_CLOUD_ROOTS -ErrorAction Ignore; Set-Location -LiteralPath $HOME")
        rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        await reload()
      }, 30000)

      it('Get-PcCloudRoot and Get-PcCloudState', async () => {
        const roots = JSON.parse(await evaluate('ConvertTo-Json -Compress -InputObject @(Get-PcCloudRoot | Where-Object Provider -eq TestCloud)')) as unknown[]
        expect(roots).toEqual([{ Name: 'Test Cloud', Provider: 'TestCloud', Path: cloud, OnDemand: true }])
        expect(await state(join(cloud, 'a.txt'))).toBe('Available')
        expect(await state(cloud)).toBe('Available')
        expect(await state(join(outside, 'o.txt'))).toBe('None')
        expect(await evaluate(`(Get-ChildItem -LiteralPath ${q(cloud)} | Get-PcCloudState | ForEach-Object State) -join ','`)).toBe('Available,Available')
        expect(await evaluate(`try { Get-PcCloudState -LiteralPath ${q(join(cloud, 'nope'))} -ErrorAction Stop } catch { $_.FullyQualifiedErrorId }`)).toMatch(/^PathNotFound/)
        // The recall attributes a provider sets: pinned wins, then unpinned, recall on access/open or offline.
        expect(await evaluate("'{0},{1},{2},{3},{4}' -f ([PwshCommander.Bridge.CloudFiles]::StateOf(0x20)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x400020)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x40010)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x1020)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x480020))")).toBe(
          'Available,OnlineOnly,OnlineOnly,OnlineOnly,AlwaysKeep',
        )
      }, 30000)

      it('Set-PcCloudState pins, frees and resets a file and a folder with everything in it', async () => {
        const a = join(cloud, 'a.txt')
        const photos = join(cloud, 'Photos')
        const deep = join(photos, 'deep', 'q.jpg')
        expect((await s.request('run', { kind: 'typed', script: `Set-PcCloudState -LiteralPath ${q(a)}, ${q(photos)} -State AlwaysKeep` }))?.success).toBe(true)
        for (const p of [a, photos, join(photos, 'p.jpg'), deep]) expect((await attrs(p)) & (PINNED | UNPINNED)).toBe(PINNED)
        expect(await state(deep)).toBe('AlwaysKeep')
        // Other attributes stay.
        expect((await attrs(a)) & 0x20).toBe(0x20)
        expect((await s.request('run', { kind: 'typed', script: `Set-PcCloudState ${q(photos)} OnlineOnly` }))?.success).toBe(true)
        expect((await attrs(deep)) & (PINNED | UNPINNED)).toBe(UNPINNED)
        expect(await state(photos)).toBe('OnlineOnly')
        expect((await attrs(a)) & PINNED).toBe(PINNED)
        expect((await s.request('run', { kind: 'typed', script: `Set-PcCloudState -LiteralPath ${q(photos)}, ${q(a)} -State Available` }))?.success).toBe(true)
        for (const p of [a, photos, deep]) expect((await attrs(p)) & (PINNED | UNPINNED)).toBe(0)
        // -WhatIf changes nothing; outside a cloud folder is an error, and nothing changes there either.
        await evaluate(`Set-PcCloudState -LiteralPath ${q(a)} -State AlwaysKeep -WhatIf`)
        expect((await attrs(a)) & PINNED).toBe(0)
        expect(await evaluate(`try { Set-PcCloudState -LiteralPath ${q(join(outside, 'o.txt'))} -State AlwaysKeep -ErrorAction Stop } catch { $_.FullyQualifiedErrorId }`)).toMatch(/^NotInCloudFolder/)
        expect((await attrs(join(outside, 'o.txt'))) & PINNED).toBe(0)
      }, 30000)

      it('lists the folder as a drive with the cloud icon, adds the column, the commands and the hotlist entry', async () => {
        const drives = (await s.request('drives', {})) as DriveInfo[]
        expect(drives.find((d) => d.name === 'Test-Cloud')).toMatchObject({ provider: 'FileSystem', description: 'Test Cloud', icon: 'cloud', path: 'Test-Cloud:\\' })
        expect(drives.find((d) => d.name === 'C')?.icon ?? null).toBeNull()
        // The drive works in the terminal and lists as the real folder.
        expect(await evaluate("(Get-ChildItem Test-Cloud:\\ -Name) -join ','")).toBe('Photos,a.txt')
        expect(((await s.request('list', { path: 'Test-Cloud:\\' })) as Listing).path).toBe(cloud)

        await evaluate(`Set-PcCloudState -LiteralPath ${q(join(cloud, 'a.txt'))} -State AlwaysKeep; Set-PcCloudState -LiteralPath ${q(join(cloud, 'Photos'))} -State OnlineOnly`)
        const l = (await s.request('list', { path: cloud })) as Listing
        const col = l.columns!.findIndex((c) => c.name === CLOUD)
        expect(col).toBeGreaterThanOrEqual(0)
        const cell = (n: string): string | undefined => l.items.find((i) => i.n === n)?.c?.[col]
        expect(cell('a.txt')).toBe('\u25CF')
        expect(cell('Photos')).toBe('\u2601')
        // Only in cloud folders.
        expect(((await s.request('list', { path: outside })) as Listing).columns?.some((c) => c.name === CLOUD) ?? false).toBe(false)

        const { def } = await reload()
        const scoped = def.commands.filter((c) => c.name.startsWith('cloud-'))
        expect(scoped.map((c) => c.name)).toEqual(['cloud-keep', 'cloud-free', 'cloud-auto'])
        for (const c of scoped) expect(c.scope).toEqual({ provider: ['FileSystem'], path: expect.arrayContaining([cloud]) })
        const titles = def.menu.map((m) => m.title)
        expect(titles.slice(titles.indexOf('Calculate size') + 1)).toEqual(expect.arrayContaining(['Always keep on this device', 'Free up space', 'Stop always keeping']))
        expect(def.hotlist?.find((h) => h.title === 'Cloud drives')).toBeDefined()
      }, 60000)

      it('replaces its drive when the folder moves and removes it when the plugin is off', async () => {
        const moved = join(root, 'cloud-moved', 'Test Cloud')
        mkdirSync(moved, { recursive: true })
        await evaluate(`$env:PWSHCMD_CLOUD_ROOTS = ${q(`TestCloud|Test Cloud|${moved}`)}`)
        await reload()
        expect(await evaluate("(Get-PSDrive Test-Cloud).Root")).toBe(moved)
        expect(await evaluate("[bool](Get-PSDrive Test-Cloud-2 -ErrorAction Ignore)")).toBe('False')
        await reload(['CloudDrives'])
        expect(await evaluate("[bool](Get-PSDrive Test-Cloud -ErrorAction Ignore)")).toBe('False')
        await evaluate(`$env:PWSHCMD_CLOUD_ROOTS = ${q(`TestCloud|Test Cloud|${cloud}`)}`)
        await reload()
        expect(await evaluate("(Get-PSDrive Test-Cloud).Root")).toBe(cloud)
      }, 60000)
    })
  })
})
