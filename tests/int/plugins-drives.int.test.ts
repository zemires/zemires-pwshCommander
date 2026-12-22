// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): plugin drives, scoped keys, decorations and columns.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { waitFor } from './helpers'
import { evaluate, makePlugin, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { BridgeEvent, DecorateEvent, DriveInfo, FileHead, Listing } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  // Register-PcDrive: a drive whose folders come from the plugin's scriptblocks (#19).
  describe('plugin drives', () => {
    /** A drive over an in-memory tree: '' is the root, 'sub' a folder; a trailing '/' marks a container. */
    const demoEntry = [
      "$script:DemoTree = @{ '' = @('sub/', 'top.txt', 'odd [1]''s.txt'); 'sub' = @('leaf.txt', 'deeper/'); 'sub\\deeper' = @() }",
      '$script:DemoLog = [System.Collections.Generic.List[string]]::new()',
      'function Get-DemoChild([string]$Path) {',
      '  foreach ($n in $script:DemoTree[$Path]) {',
      "    $c = $n.EndsWith('/')",
      "    [pscustomobject]@{ PSTypeName = 'Demo.Item'; Name = $n.TrimEnd('/'); IsContainer = $c; Length = $(if ($c) { $null } else { 42 }); LastWriteTime = [datetime]::new(2026, 1, 2, 3, 4, 5, [DateTimeKind]::Utc) }",
      '  }',
      '}',
      "Register-PcDrive Demo -Description 'Demo drive' -Icon star -Refresh 2s -List { param($Path) Get-DemoChild $Path } -Remove { param($Path) $script:DemoLog.Add(\"remove $Path\") } -Rename { param($Path, $NewName) $script:DemoLog.Add(\"rename $Path $NewName\") }",
      // A second drive: creates and copies, and its -List throws below 'bad'.
      "Register-PcDrive Spare -List { param($Path) if ($Path -eq 'bad') { throw 'cannot list bad' }; [pscustomobject]@{ Name = 'a' }; [pscustomobject]@{ Name = 'bad'; IsContainer = $true } } -NewItem { param($Path, $ItemType, $Value) $script:DemoLog.Add(\"new $Path $ItemType\") } -Copy { param($Path, $Destination) $script:DemoLog.Add(\"copy $Path $Destination\") } -Read { param($Path) if ($Path -eq 'bad') { throw 'cannot read bad' }; @{ Text = '{\"a\":1}'; Language = 'JSON' } }",
    ]
    const log = async (): Promise<string> => {
      const text = await evaluate("$script:DemoLog -join '|'; $script:DemoLog.Clear()")
      return text
    }
    let demoDir = ''

    /** Format data the plugin ships for its items: a table with a computed column. */
    const demoFormat = `<?xml version="1.0" encoding="utf-8"?>
<Configuration><ViewDefinitions><View>
  <Name>Demo.Item</Name>
  <ViewSelectedBy><TypeName>Demo.Item</TypeName></ViewSelectedBy>
  <TableControl>
    <TableHeaders><TableColumnHeader><Label>Name</Label><Width>20</Width></TableColumnHeader><TableColumnHeader><Label>Kind</Label><Width>8</Width></TableColumnHeader></TableHeaders>
    <TableRowEntries><TableRowEntry><TableColumnItems>
      <TableColumnItem><PropertyName>Name</PropertyName></TableColumnItem>
      <TableColumnItem><ScriptBlock>if ($_.IsContainer) { 'folder' } else { 'file' }</ScriptBlock></TableColumnItem>
    </TableColumnItems></TableRowEntry></TableRowEntries>
  </TableControl>
</View></ViewDefinitions></Configuration>
`

    beforeAll(async () => {
      demoDir = makePlugin(userDir, 'DemoDrive', {}, [...demoEntry, "Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Demo.format.ps1xml')"])
      writeFileSync(join(demoDir, 'Demo.format.ps1xml'), demoFormat)
      const { def } = await reload()
      expect(def.errors.filter((e) => e.includes('DemoDrive'))).toEqual([])
      // The listing pool is replaced in the background after a reload: wait until it has the drive.
      for (let i = 0; i < 50; i++) {
        if (await s.request('list', { path: 'Demo:\\' }).then(() => true, () => false)) break
        await new Promise((r) => setTimeout(r, 200))
      }
    }, 30000)

    afterAll(async () => {
      await s.request('run', { kind: 'silent', script: "Set-Location -LiteralPath $HOME" })
      // pwsh may still hold a file of the plugin open for a moment (EPERM on Windows).
      rmSync(demoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      await reload()
    }, 30000)

    it('lists, navigates and gets items in the terminal', async () => {
      expect(await evaluate("(Get-ChildItem Demo:\\ | ForEach-Object Name) -join ','")).toBe("sub,top.txt,odd [1]'s.txt")
      expect(await evaluate("Set-Location Demo:\\sub; (Get-ChildItem | ForEach-Object Name) -join ','; (Get-Location).Path")).toBe('leaf.txt,deeper\r\nDemo:\\sub')
      expect(await evaluate("(Get-Item -LiteralPath Demo:\\sub\\leaf.txt).Length; (Get-Item Demo:\\sub).PSIsContainer; Test-Path Demo:\\nope")).toBe('42\r\nTrue\r\nFalse')
      await s.request('run', { kind: 'silent', script: 'Set-Location -LiteralPath $HOME' })
    })

    it("shows the plugin's format data in the format view", async () => {
      const l = (await s.request('list', { path: 'Demo:\\', format: true })) as Listing
      expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind'])
      expect(l.items.map((i) => [i.n, i.f?.[1]])).toEqual([
        ['sub', 'folder'],
        ['top.txt', 'file'],
        ["odd [1]'s.txt", 'file'],
      ])
    })

    it('selects drive items with Select-PcItem and lists them with Show-PcList', async () => {
      s.setSelection(
        { dir: 'Demo:\\', provider: 'PcScript', selected: [], cursor: null },
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
      )
      let sel = waitFor(s, 'select')
      await s.request('run', { kind: 'typed', script: "Get-ChildItem Demo:\\ | Where-Object Name -like '*.txt' | Select-PcItem" })
      expect(await sel).toMatchObject({ side: 'active', dir: null, names: ['top.txt', "odd [1]'s.txt"] })
      // Items of another folder of the drive: the panel goes there first.
      sel = waitFor(s, 'select')
      await s.request('run', { kind: 'typed', script: 'Get-ChildItem Demo:\\sub | Select-PcItem' })
      expect(await sel).toMatchObject({ dir: 'Demo:\\sub', names: ['leaf.txt', 'deeper'] })

      const shown = waitFor(s, 'list')
      await s.request('run', { kind: 'typed', script: 'Get-ChildItem Demo:\\sub | Show-PcList -Title Demo' })
      const l = await shown
      expect(l.provider).toBe('PcScript')
      expect(l.items.map((i) => [i.n, i.p])).toEqual([
        ['leaf.txt', 'Demo:\\sub\\leaf.txt'],
        ['deeper', 'Demo:\\sub\\deeper'],
      ])
      expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind'])
    }, 30000)

    it('refuses to remove or rename the drive root, and stops recursing a tree without end', async () => {
      await log()
      const err = (cmd: string): Promise<string> => evaluate(`try { ${cmd} -ErrorAction Stop | Out-Null; 'no error' } catch { $_.Exception.Message }`)
      expect(await err('Remove-Item -LiteralPath Demo:\\ -Recurse -Force')).toMatch(/root/i)
      expect(await err('Rename-Item -LiteralPath Demo:\\ -NewName x')).toMatch(/root/i)
      expect(await log()).toBe('')
      // A -List that ignores $Path: every folder holds itself.
      await s.request('run', { kind: 'silent', script: "Register-PcDrive Loop -List { [pscustomobject]@{ Name = 'again'; IsContainer = $true } }" })
      const out = await evaluate("$n = @(Get-ChildItem Loop:\\ -Recurse -ErrorAction SilentlyContinue -ErrorVariable e).Count; \"$n $($e.Count -gt 0)\"; Remove-PSDrive Loop")
      const [n, warned] = out.split(' ')
      expect(Number(n)).toBeGreaterThan(10)
      // At most 64 levels below the folder, like -Depth 64: 65 levels listed.
      expect(Number(n)).toBeLessThanOrEqual(65)
      expect(warned).toBe('True')
      expect(await evaluate("@(Get-ChildItem Demo:\\ -Recurse -Depth 0).Count")).toBe('3')
    }, 30000)

    it("is not offered where the session has another provider's drive of that name", async () => {
      // The user's session (a profile, startup.ps1) has a drive Clash: the listing pool, without a profile, must
      // not show the plugin's Clash: in its place, or the panel and the typed commands would disagree.
      const clashDir = join(root, 'clash')
      mkdirSync(clashDir, { recursive: true })
      writeFileSync(join(clashDir, 'real.txt'), 'x')
      await s.request('run', { kind: 'silent', script: `New-PSDrive Clash FileSystem ${q(clashDir)} -Scope Global | Out-Null` })
      const plugin = makePlugin(userDir, 'ClashDrive', {}, ["Register-PcDrive Clash -List { [pscustomobject]@{ Name = 'fake.txt' } }"])
      try {
        const { def } = await reload()
        expect(def.errors.some((e) => e.includes('ClashDrive') && /exists already/.test(e))).toBe(true)
        // Give the pool time to be replaced, then compare.
        await new Promise((r) => setTimeout(r, 1500))
        for (let i = 0; i < 5; i++) {
          const drives = (await s.request('drives', {})) as DriveInfo[]
          expect(drives.find((d) => d.name === 'Clash')?.provider ?? 'FileSystem').not.toBe('PcScript')
          const l = await s.request('list', { path: 'Clash:\\' }).then((x) => x as Listing, () => null)
          expect(l?.pcDrive ?? null).toBeNull()
          expect(l?.items.map((x) => x.n) ?? []).not.toContain('fake.txt')
          await new Promise((r) => setTimeout(r, 300))
        }
      } finally {
        rmSync(plugin, { recursive: true, force: true })
        await s.request('run', { kind: 'silent', script: 'Remove-PSDrive Clash -Scope Global' })
        await reload()
      }
    }, 40000)

    it('is in the drive menu with its description and icon', async () => {
      const drives = (await s.request('drives', {})) as DriveInfo[]
      const demo = drives.find((d) => d.name === 'Demo')
      expect(demo).toMatchObject({ provider: 'PcScript', path: 'Demo:\\', description: 'Demo drive', icon: 'star' })
    })

    it('lists in the panel with sizes, dates, parent and the drive operations', async () => {
      // The pool may still be opening with the plugin (after the reload in beforeAll).
      let root: Listing | null = null
      for (let i = 0; i < 50 && !root; i++) {
        root = (await s.request('list', { path: 'Demo:\\' }).catch(() => null)) as Listing | null
        if (!root) await new Promise((r) => setTimeout(r, 200))
      }
      expect(root).toMatchObject({ path: 'Demo:\\', provider: 'PcScript', parent: null })
      expect(root!.items.map((e) => [e.n, e.d, e.s])).toEqual([
        ['sub', true, -1],
        ['top.txt', false, 42],
        ["odd [1]'s.txt", false, 42],
      ])
      expect(root!.items[1].m).toBe(Date.UTC(2026, 0, 2, 3, 4, 5))
      expect(root!.pcDrive).toEqual({ name: 'Demo', ops: ['remove', 'rename'], refresh: 2000 })
      const sub = (await s.request('list', { path: 'Demo:\\sub' })) as Listing
      expect(sub).toMatchObject({ path: 'Demo:\\sub', parent: 'Demo:\\' })
      expect(sub.items.map((e) => e.n)).toEqual(['leaf.txt', 'deeper'])
    }, 30000)

    it('maps Remove-Item, Rename-Item, New-Item and copies to the scriptblocks', async () => {
      await log()
      await s.request('run', { kind: 'silent', script: "Remove-Item -LiteralPath \"Demo:\\odd [1]'s.txt\", Demo:\\sub -Recurse -Force" })
      await s.request('run', { kind: 'silent', script: 'Rename-Item -LiteralPath Demo:\\top.txt -NewName new.txt' })
      await s.request('run', { kind: 'silent', script: 'New-Item -ItemType Directory -Path Spare:\\made | Out-Null' })
      await s.request('run', { kind: 'silent', script: 'Copy-PcDriveItem -LiteralPath Spare:\\a -Destination C:\\tmp' })
      await s.request('run', { kind: 'silent', script: 'Copy-Item -LiteralPath Spare:\\a -Destination Spare:\\b' })
      expect((await log()).split('|')).toEqual([
        "remove odd [1]'s.txt",
        'remove sub',
        'rename top.txt new.txt',
        'new made Directory',
        'copy a C:\\tmp',
        'copy a Spare:\\b',
      ])
    })

    it('says which operation a drive lacks, and reports a failing -List', async () => {
      const err = (cmd: string): Promise<string> => evaluate(`try { ${cmd} -ErrorAction Stop | Out-Null; 'no error' } catch { $_.Exception.Message }`)
      expect(await err('New-Item -ItemType Directory -Path Demo:\\x')).toBe('Demo: cannot create items (the plugin gave no -NewItem).')
      expect(await err('Copy-PcDriveItem -LiteralPath Demo:\\top.txt -Destination C:\\tmp')).toBe('Demo: cannot copy items (the plugin gave no -Copy).')
      expect(await err('Remove-Item -LiteralPath Spare:\\a -Force')).toBe('Spare: cannot remove items (the plugin gave no -Remove).')
      expect(await err('Rename-Item -LiteralPath Spare:\\a -NewName z')).toBe('Spare: cannot rename items (the plugin gave no -Rename).')
      expect(await err('Copy-PcDriveItem -LiteralPath $HOME -Destination C:\\tmp')).toMatch(/not on a plugin drive/)
      expect(await err('Get-ChildItem Spare:\\bad')).toBe('cannot list bad')
      await expect(s.request('list', { path: 'Spare:\\bad' })).rejects.toThrow(/cannot list bad/)
    })

    it('views an item through -Read (API 1.3), with its language', async () => {
      expect(await s.request('read', { path: 'Spare:\\a', max: 1000 })).toEqual({
        path: 'Spare:\\a', size: 7, truncated: false, binary: false, text: '{"a":1}', language: 'json',
      })
      expect(await s.request('read', { path: 'Spare:\\a', max: 3 })).toMatchObject({ size: 7, truncated: true, text: '{"a' })
      // Without -Read, the item's properties (Format-List).
      expect(((await s.request('read', { path: 'Demo:\\top.txt', max: 1000 })) as FileHead).text).toMatch(/Name\s*: top\.txt/)
      await expect(s.request('read', { path: 'Spare:\\bad', max: 1000 })).rejects.toThrow(/cannot read bad/)
      expect(((await s.request('list', { path: 'Spare:\\' })) as Listing).pcDrive?.ops).toEqual(['newItem', 'copy', 'read'])
    })

    it('keeps the terminal inside the drive across a reload, and drops the drive when the plugin is disabled', async () => {
      await s.request('run', { kind: 'silent', script: 'Set-Location Demo:\\sub' })
      await reload()
      expect(await evaluate('(Get-Location).Path; (Get-ChildItem | ForEach-Object Name) -join ","')).toBe('Demo:\\sub\r\nleaf.txt,deeper')
      await s.request('run', { kind: 'silent', script: 'Set-Location -LiteralPath $HOME' })
      await reload(['DemoDrive'])
      expect(await evaluate('[bool](Get-PSDrive Demo -ErrorAction Ignore)')).toBe('False')
      await reload()
      expect(await evaluate('[bool](Get-PSDrive Demo -ErrorAction Ignore)')).toBe('True')
    }, 30000)
  })

  // docs/plugins.md walks through this plugin: it must load cleanly and do what the text says.
  describe('scoped keys', () => {
    it('sends -Provider and -Path as a scope; replaces and removes only within the same scope', async () => {
      const dir = makePlugin(userDir, 'Scoped', {}, [
        "Set-PcKey F4 view -Provider Registry -Title Look",
        "Set-PcKey F4 view -Provider registry -Title Look2",
        "Set-PcKey F4 edit -Path 'C:\\x\\*'",
        "Remove-PcKey F4 -Path 'C:\\x\\*'",
        'Add-PcCommand scoped-cmd { 1 }',
        'Add-PcCommand scoped-cmd { 2 } -Provider PcScript -Path Demo:\\',
        "Add-PcMenuItem 'Open' view -Provider Registry",
        "Add-PcMenuItem 'Scoped only' view -Path 'Demo:\\'",
        "Remove-PcMenuItem 'Scoped only' -Path 'demo:\\'",
      ])
      try {
        const { def } = await reload()
        expect(def.errors.filter((e) => e.includes('Scoped'))).toEqual([])
        const f4 = def.keys.filter((k) => k.chord === 'F4' && k.scope)
        // Keys are sent in order, scoped like unscoped: the app lets a later key of the same chord and scope win.
        expect(f4).toEqual([
          expect.objectContaining({ action: 'view', title: 'Look', scope: { provider: ['Registry'], path: [] } }),
          expect.objectContaining({ action: 'view', title: 'Look2', scope: { provider: ['registry'], path: [] } }),
          expect.objectContaining({ action: 'edit', scope: { provider: [], path: ['C:\\x\\*'] } }),
          expect.objectContaining({ remove: true, scope: { provider: [], path: ['C:\\x\\*'] } }),
        ])
        const cmds = def.commands.filter((c) => c.name === 'scoped-cmd')
        expect(cmds.map((c) => [c.script, c.scope ?? null])).toEqual([
          ['1', null],
          ['2', { provider: ['PcScript'], path: ['Demo:\\'] }],
        ])
        const open = def.menu.filter((m) => m.title === 'Open')
        expect(open.map((m) => m.scope ?? null)).toEqual([null, { provider: ['Registry'], path: [] }])
        expect(def.menu.some((m) => m.title === 'Scoped only')).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
        await reload()
      }
    }, 30000)

    it('refuses an empty -Provider or -Path instead of applying the entry everywhere', async () => {
      const dir = makePlugin(userDir, 'EmptyScope', {}, [
        'Set-PcKey F9 view -Path $env:PWSHCMD_NO_SUCH_VARIABLE',
        "Add-PcMenuItem 'Empty scope' view -Provider ''",
        "Add-PcCommand empty-scope { 1 } -Path ''",
        "Remove-PcKey F3 -Path ''",
      ])
      try {
        const { def } = await reload()
        const errors = def.errors.filter((e) => e.includes('EmptyScope'))
        expect(errors).toHaveLength(4)
        expect(errors.filter((e) => /-Path is empty/.test(e))).toHaveLength(3)
        expect(errors.filter((e) => /-Provider is empty/.test(e))).toHaveLength(1)
        expect(def.keys.some((k) => k.chord === 'F9')).toBe(false)
        expect(def.keys.some((k) => k.chord === 'F3' && k.remove)).toBe(false)
        expect(def.menu.some((m) => m.title === 'Empty scope')).toBe(false)
        expect(def.commands.some((c) => c.name === 'empty-scope')).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
        await reload()
      }
    }, 30000)
  })

  describe('decorations', () => {
    let plugin: string
    let repo: string
    let plain: string

    /** Lists a folder and waits for the decorate event that answers it. */
    const decorated = async (path: string): Promise<{ l: Listing; e: DecorateEvent }> => {
      const events: DecorateEvent[] = []
      const on = (e: BridgeEvent): void => void (e.t === 'decorate' && events.push(e))
      s.on('event', on)
      try {
        const l = await s.request('list', { path })
        expect(l.decorate).toBeTruthy()
        const deadline = Date.now() + 15000
        let e: DecorateEvent | undefined
        while (!(e = events.find((x) => x.ids.includes(l.decorate!))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
        expect(e).toBeTruthy()
        return { l, e: e! }
      } finally {
        s.off('event', on)
      }
    }

    beforeAll(async () => {
      repo = join(root, 'deco-repo')
      plain = join(root, 'deco-plain')
      mkdirSync(repo, { recursive: true })
      mkdirSync(plain, { recursive: true })
      writeFileSync(join(repo, '.decor'), '')
      writeFileSync(join(repo, 'a.txt'), 'x')
      writeFileSync(join(repo, 'bb.txt'), 'x')
      writeFileSync(join(plain, 'a.txt'), 'x')
      const scope = `-Provider FileSystem -Path ${q(join(root, 'deco-*'))}`
      plugin = makePlugin(userDir, 'Decor', { ApiVersion: '1.7' }, [
        `Register-PcFolderInfo DecoRepo ${scope} -Tag deco -Test { param($F) Test-Path -LiteralPath (Join-Path $F '.decor') } -Folder { param($F) @{ Status = 'st-ok'; Title = 'the title'; Tags = 'extra' } }`,
        `Register-PcFolderInfo BadTest ${scope} -Test { throw 'testfail' }`,
        `Register-PcColumn DState ${scope} -Tag deco -Width 3 -Folder { param($F, $Names) $h = @{}; foreach ($n in $Names) { $h[$n] = "S$($n.Length)" }; $h }`,
        `Register-PcColor DFolder ${scope} -Tag deco -Folder { param($F, $Names) @{ 'a.txt' = 'yellow'; 'bb.txt' = @{ Color = '#112233'; Bold = $true } } }`,
        `Register-PcColor DItem ${scope} -Tag deco -Item { param($I) if ($I.Name -eq 'a.txt') { $PSStyle.Italic } }`,
        `Register-PcColor DLater ${scope} -Tag deco -Folder { param($F, $Names) @{ 'a.txt' = 'brightRed' } }`,
        "Set-PcKey Ctrl+Shift+F11 { 'deco' } -Tag deco",
        "Add-PcMenuItem 'Deco only' { 'x' } -Tag deco, extra",
      ])
      const { def } = await reload()
      expect(def.errors.filter((e) => e.includes('Decor'))).toEqual([])
      expect(def.keys.find((k) => k.chord === 'Ctrl+Shift+F11')?.scope).toEqual({ provider: [], path: [], tag: ['deco'] })
      expect(def.menu.find((m) => m.title === 'Deco only')?.scope?.tag).toEqual(['deco', 'extra'])
    }, 30000)

    afterAll(async () => {
      rmSync(plugin, { recursive: true, force: true })
      await reload()
    }, 30000)

    it('tags a folder by its test and decorates it after the listing', async () => {
      const { l, e } = await decorated(repo)
      expect(l.tags).toEqual(['deco'])
      expect(l.decorErrors).toEqual({ BadTest: expect.stringMatching(/testfail/) })
      expect(l.columns).toEqual([{ name: 'DState', width: 3, align: 'left', deferred: true }])
      expect(l.items.find((i) => i.n === 'a.txt')?.c).toEqual([''])
      expect(e.path).toBe(repo)
      const at = (n: string): number => l.items.findIndex((i) => i.n === n)
      expect(new Map(e.columns.DState)).toEqual(new Map([[at('a.txt'), 'S5'], [at('bb.txt'), 'S6'], [at('.decor'), 'S6']]))
      const style = (n: string) => e.palette[e.styles.find(([i]) => i === at(n))![1]]
      // Merged per property in registration order: DFolder's colour, DItem's italic, then DLater's colour wins.
      expect(style('a.txt')).toEqual({ c: 'ansi:9', i: true })
      expect(style('bb.txt')).toEqual({ c: '#112233', b: true })
      expect(e.status).toBe('st-ok')
      expect(e.title).toBe('the title')
      expect(e.tags).toEqual(expect.arrayContaining(['deco', 'extra']))
      expect(e.errors).toEqual({})
    }, 30000)

    it('leaves a folder whose test fails alone', async () => {
      const l = await s.request('list', { path: plain })
      expect(l.tags ?? null).toBeNull()
      expect(l.columns ?? null).toBeNull()
      // No info's -Folder runs where its test failed, and the tagged rules do not apply.
      expect(l.decorate ?? null).toBeNull()
    }, 30000)

    it('shows up to 6 -Folder columns, apart from the 3 per-item ones (API 1.14)', async () => {
      const scope = `-Provider FileSystem -Path ${q(plain)}`
      // Typed outside a plugin load, so they join the current set (the afterAll's reload drops them).
      await evaluate(
        [
          ...[1, 2, 3, 4].map((i) => `Register-PcColumn V${i} ${scope} -Value { param($I) 'v' }`),
          ...[1, 2, 3, 4, 5, 6, 7].map((i) => `Register-PcColumn F${i} ${scope} -Folder { param($F, $Names) @{} }`),
        ].join('; '),
      )
      try {
        const l = await s.request('list', { path: plain })
        expect(l.columns?.map((c) => c.name)).toEqual(['V1', 'V2', 'V3', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6'])
      } finally {
        await reload()
      }
    }, 30000)

    it('reports the rules in Test-PcPlugin', async () => {
      expect(await evaluate(`((Test-PcPlugin ${q(plugin)} 3>$null).Decorations | Sort-Object) -join ','`)).toBe('BadTest,DecoRepo,DFolder,DItem,DLater')
    }, 30000)
  })

  describe('columns', () => {
    let colPlugin: string
    let cols: string
    let slow: string

    beforeAll(async () => {
      cols = join(root, 'cols')
      slow = join(root, 'slow')
      mkdirSync(cols, { recursive: true })
      mkdirSync(slow, { recursive: true })
      writeFileSync(join(cols, 'ab.txt'), 'x')
      writeFileSync(join(cols, 'c.txt'), 'x')
      for (let i = 0; i < 80; i++) writeFileSync(join(slow, `f${i}.txt`), 'x')
      mkdirSync(join(root, 'block'), { recursive: true })
      writeFileSync(join(root, 'block', 'b.txt'), 'x')
      mkdirSync(join(root, 'tabcol'), { recursive: true })
      writeFileSync(join(root, 'tabcol', 't.txt'), 'x')
      colPlugin = makePlugin(userDir, 'Col', {}, [
        'function Get-PcColLen($Item) { "$($Item.Name.Length * 2)" }',
        `Register-PcColumn -Name Len2 -Provider FileSystem -Path ${q(join(root, 'cols*'))} -Width 6 -Align Right -Value { param($Item) Get-PcColLen $Item }`,
        `Register-PcColumn -Name Bad -Provider FileSystem -Path ${q(join(root, 'cols*'))} -Value { param($Item) throw 'colfail' }`,
        `Register-PcColumn -Name Slow -Provider FileSystem -Path ${q(join(root, 'slow*'))} -Value { param($Item) Start-Sleep -Milliseconds 50; 'z' }`,
        // A .NET call that PowerShell cannot stop (a slow share, DNS).
        `Register-PcColumn -Name Block -Provider FileSystem -Path ${q(join(root, 'block*'))} -Value { param($Item) [Threading.Thread]::Sleep(8000); 'b' }`,
        `Register-PcColumn -Name Tab -Provider FileSystem -Path ${q(join(root, 'tabcol*'))} -Value { param($Item) New-PcSession 'Get-Date'; 't' }`,
      ])
      const { def } = await reload()
      expect(def.errors.filter((e) => e.includes('Col'))).toEqual([])
    }, 30000)

    afterAll(async () => {
      rmSync(colPlugin, { recursive: true, force: true })
      await reload()
    }, 30000)

    it('adds a column only in its scope', async () => {
      const l = await s.request('list', { path: cols })
      expect(l.columns).toEqual([
        { name: 'Len2', width: 6, align: 'right' },
        { name: 'Bad', width: 10, align: 'left', error: expect.stringMatching(/colfail/) },
      ])
      expect(l.items.find((i) => i.n === 'ab.txt')?.c).toEqual(['12', ''])
      expect(l.items.find((i) => i.n === 'c.txt')?.c).toEqual(['10', ''])
      // A sub-folder is in scope too (the folder or any folder above it).
      mkdirSync(join(cols, 'sub'), { recursive: true })
      writeFileSync(join(cols, 'sub', 'd.txt'), 'x')
      expect((await s.request('list', { path: join(cols, 'sub') })).items[0].c).toEqual(['10', ''])
      const out = await s.request('list', { path: root })
      expect(out.columns ?? null).toBeNull()
      expect(out.items.every((i) => i.c === undefined)).toBe(true)
    }, 30000)

    it('keeps columns within their budget', async () => {
      const started = Date.now()
      const l = await s.request('list', { path: slow })
      expect(Date.now() - started).toBeLessThan(6000)
      expect(l.columnsCut).toBe(true)
      const cells = l.items.map((i) => i.c?.[0])
      expect(cells).toContain('z')
      expect(cells).toContain('')
      expect(cells.every((c) => c === 'z' || c === '')).toBe(true)
    }, 30000)

    it('returns at the budget even when a value blocks, without tying up the pool', async () => {
      // The value blocks for 8 s and the column budget is 2 s: under 6 s means the listing did not wait for the
      // value, with room for a slow CI runner.
      const limit = 6000
      const block = join(root, 'block')
      // The reload in beforeAll left a fresh pool with one runspace, and the pool opens the others (each loading
      // the plugins) only when parallel requests need them. On a CI runner, opening them took longer than the limit,
      // which the step below then measured instead of the blocking value. So open all four first: parallel rounds
      // until one comes back quickly (5 ms per listing here once warm, 200-600 ms while runspaces open).
      for (let round = 0; round < 6; round++) {
        const t = Date.now()
        await Promise.all([1, 2, 3, 4].map(() => s.request('list', { path: root })))
        if (Date.now() - t < 100) break
      }
      let started = Date.now()
      const l = await s.request('list', { path: block })
      expect(Date.now() - started).toBeLessThan(limit)
      expect(l.columnsCut).toBe(true)
      expect(l.items[0].c).toEqual([''])
      // Listing it again while the first value still blocks does not start another one.
      started = Date.now()
      await Promise.all([1, 2, 3, 4].map(() => s.request('list', { path: block })))
      expect(Date.now() - started).toBeLessThan(limit)
      // The pool still lists other folders at once.
      started = Date.now()
      await s.request('list', { path: cols })
      expect(Date.now() - started).toBeLessThan(limit)
    }, 30000)

    it('refuses New-PcSession in listing runspaces', async () => {
      let opened = false
      const on = (e: BridgeEvent): void => void (e.t === 'newSession' && (opened = true))
      s.on('event', on)
      try {
        const l = await s.request('list', { path: join(root, 'tabcol') })
        expect(l.columns?.[0].error).toMatch(/listing runspaces/)
        await new Promise((r) => setTimeout(r, 1000))
        expect(opened).toBe(false)
      } finally {
        s.off('event', on)
      }
    }, 30000)

    it('matches a drive root as -Path', async () => {
      const driveRoot = resolve(root).slice(0, 3) // C:\
      await s.request('run', { kind: 'silent', script: `Register-PcColumn -Name RootCol -Provider FileSystem -Path ${q(driveRoot)} -Value { 'r' }` })
      try {
        const l = await s.request('list', { path: root })
        expect(l.columns?.map((c) => c.name)).toContain('RootCol')
      } finally {
        await reload()
      }
    }, 30000)

    it('is not registered by listing runspaces', async () => {
      // Every pool runspace loads the plugin too; only the main session's registrations count, so a reload
      // that drops the plugin drops its columns, however many runspaces opened meanwhile.
      await Promise.all([1, 2, 3, 4].map(() => s.request('list', { path: cols })))
      rmSync(colPlugin, { recursive: true, force: true })
      await reload()
      await Promise.all([1, 2, 3, 4].map(() => s.request('list', { path: slow })))
      expect((await s.request('list', { path: cols })).columns ?? null).toBeNull()
      colPlugin = makePlugin(userDir, 'Col', {}, [])
    }, 60000)
  })
})
