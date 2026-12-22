// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): Find-PcItem, Show-PcList and Select-PcItem.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { waitFor } from './helpers'
import { dir, out, resetOut, s, useBridgeSession } from './bridgeSession'
import * as ps from '../../src/renderer/src/lib/ps'

describe('PwshSession + bridge', () => {
  useBridgeSession()

  it('finds files by name and text, inside zip archives too, and keeps them in $found', async () => {
    const root = join(dir, 'findme')
    mkdirSync(join(root, 'deep'), { recursive: true })
    writeFileSync(join(root, 'a.md'), 'Needle here')
    writeFileSync(join(root, 'deep', 'b.md'), 'no match')
    writeFileSync(join(root, 'deep', 'c.txt'), 'needle')
    expect((await s.request('run', { kind: 'typed', script: ps.packCmd(q(join(root, 'deep')), join(root, 'z.zip')) }))?.success).toBe(true)
    const opts: ps.FindOptions = {
      name: '*.md;*.txt',
      nameRegex: false,
      paths: q(root),
      depth: -1,
      archives: true,
      text: 'needle',
      caseSensitive: false,
      wholeWord: true,
      textRegex: false,
      notContaining: false,
    }
    const report = join(dir, 'found.txt')
    expect((await s.request('run', { kind: 'typed', script: ps.findCmd(opts) }))?.success).toBe(true)
    await s.request('run', { kind: 'typed', script: `$found.FullName | Sort-Object | Set-Content -LiteralPath ${q(report)}` })
    expect(readFileSync(report, 'utf8').trim().split(/\r?\n/)).toEqual(
      [join(root, 'a.md'), join(root, 'deep', 'c.txt'), join(root, 'z.zip', 'deep', 'c.txt')].sort(),
    )
    // Listed in the terminal like Get-ChildItem (a long path wraps).
    expect(out.replace(/\r?\n/g, '')).toContain('Directory: ' + root)
    // Depth 0 and case-sensitive text: only the top folder, and "Needle" does not match "needle".
    await s.request('run', { kind: 'typed', script: ps.findCmd({ ...opts, depth: 0, caseSensitive: true }) + ' | Out-Null' })
    await s.request('run', { kind: 'typed', script: `@($found).Count | Set-Content -LiteralPath ${q(report)}` })
    expect(readFileSync(report, 'utf8').trim()).toBe('0')

    // Alt+F7 then shows $found in the list popup (Show-PcList): files and zip entries in one table view.
    const shown = waitFor(s, 'list')
    resetOut()
    expect((await s.request('run', { kind: 'typed', script: ps.findAndShowCmd(opts) }))?.success).toBe(true)
    expect(out).not.toContain('Directory: ' + root) // only the popup lists them
    const l = await shown
    expect(l.title).toBe('Find: *.md;*.txt containing "needle"')
    expect(l.provider).toBe('Archive') // files and zip entries: the archive cmdlets take both
    expect(l.items.map((i) => i.p).sort()).toEqual(
      [join(root, 'a.md'), join(root, 'deep', 'c.txt'), join(root, 'z.zip', 'deep', 'c.txt')].sort(),
    )
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Mode', 'LastWriteTime', 'Length', 'Name'])
    const entry = l.items.find((i) => i.p.includes('z.zip'))
    expect(entry?.f?.[3]).toBe('c.txt') // the zip entry's own Name fills the files' Name column
    expect(entry?.s).toBe(6)
  }, 30000)

  it('shows any collection with Show-PcList, columns by its type', async () => {
    const shown = waitFor(s, 'list')
    await s.request('run', { kind: 'typed', script: "Get-ChildItem Env: | Where-Object Name -eq 'Path' | Show-PcList -Title Env" })
    const l = await shown
    expect(l.title).toBe('Env')
    expect(l.provider).toBe('Environment')
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Value'])
    expect(l.items).toHaveLength(1)
    expect(l.items[0].p).toMatch(/Environment::Path$/i)

    // Objects without a path or format data: their properties; an empty list still opens.
    const custom = waitFor(s, 'list')
    await s.request('run', { kind: 'typed', script: 'Show-PcList @([pscustomobject]@{ Name = "x"; Size = 3 })' })
    const c = await custom
    expect(c.format?.columns.map((x) => x.label)).toEqual(['Name', 'Size'])
    expect(c.items[0].p).toBe('')
    const empty = waitFor(s, 'list')
    await s.request('run', { kind: 'typed', script: 'Show-PcList @() -Title Nothing' })
    expect((await empty).items).toEqual([])
  })

  it('selects items in a panel with Select-PcItem', async () => {
    const sub = join(dir, 'sub')
    s.setSelection(
      { dir, provider: 'FileSystem', selected: [], cursor: null },
      { dir: sub, provider: 'FileSystem', selected: [], cursor: null },
    )
    // Items of the active panel's folder: their names, in the active panel.
    let sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: `Get-ChildItem -LiteralPath '${dir}' -Filter *.txt | Select-PcItem` })
    let e = await sel
    expect(e).toMatchObject({ side: 'active', dir: null, add: false })
    expect([...e.names].sort()).toEqual(expect.arrayContaining(['a.txt', "it's.txt"]))

    // A path elsewhere: the panel goes to its folder; -Other -Add pass through; bare names are kept as they are.
    writeFileSync(join(sub, 'b.txt'), 'b')
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: `Select-PcItem '${join(sub, 'b.txt')}' -Add` })
    e = await sel
    expect(e).toMatchObject({ side: 'active', dir: sub, names: ['b.txt'], add: true })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: "'x.txt' | Select-PcItem -Other" })
    expect(await sel).toMatchObject({ side: 'other', dir: null, names: ['x.txt'] })

    // Registry keys match the panel's folder through its drive; no input clears the selection.
    s.setSelection({ dir: 'HKCU:\\Software', provider: 'Registry', selected: [], cursor: null }, { dir, provider: 'FileSystem', selected: [], cursor: null })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: "Get-Item 'HKCU:\\Software\\Microsoft' | Select-PcItem" })
    expect(await sel).toMatchObject({ dir: null, names: ['Microsoft'] })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: "Get-Item 'HKCU:\\Environment' | Select-PcItem" })
    expect(await sel).toMatchObject({ dir: 'HKCU:\\', names: ['Environment'] })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: 'Select-PcItem @()' })
    expect(await sel).toMatchObject({ names: [], dir: null, add: false })

    // -Cursor: the first item of the panel's folder, also one not there yet; one elsewhere sends nothing.
    s.setSelection({ dir, provider: 'FileSystem', selected: [], cursor: null }, { dir: sub, provider: 'FileSystem', selected: [], cursor: null })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: `Select-PcItem -Cursor '${join(sub, 'b.txt')}'; Select-PcItem -Cursor '${join(dir, 'new.txt')}', '${join(dir, 'a.txt')}'` })
    expect(await sel).toMatchObject({ side: 'active', names: ['new.txt'], dir: null, add: false, cursor: true })
  }, 30000)
})
