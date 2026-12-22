// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { bridgeDir, buildMemStore, waitFor } from './helpers'
import type { BridgeEvent, Listing, PluginInfo } from '../../src/shared/protocol'

// Binary modules of a plugin (manifest key Modules, API 1.2): a provider the session and the pool know.
describe('plugin modules', () => {
  let s: PwshSession
  let root: string
  let shipped: string
  let user: string
  let n = 0

  function writePlugin(parent: string, name: string, manifestExtra: string, module?: string): string {
    const d = join(parent, name)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'plugin.psd1'), `@{\r\n  Name = ${q(name)}\r\n  Version = '1.0.0'\r\n  ApiVersion = '1.2'\r\n  EntryScript = 'entry.ps1'\r\n${manifestExtra}\r\n}\r\n`)
    writeFileSync(join(d, 'entry.ps1'), '')
    if (module) cpSync(module, join(d, 'PcMem.dll'))
    return d
  }

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  async function reload(disabled: string[] = []): Promise<PluginInfo[]> {
    const plugins = waitFor(s, 'plugins')
    await s.request('run', { kind: 'silent', script: `$global:__pcDisabledPlugins = @(${disabled.map(q).join(', ')}); . $__pcLoadKeys` })
    return (await plugins).plugins
  }

  let startup: PluginInfo[] = []
  let memDir = ''

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-modules-')))
    shipped = join(root, 'shipped')
    user = join(root, 'user')
    mkdirSync(shipped, { recursive: true })
    const dll = buildMemStore(join(root, 'build'))
    memDir = writePlugin(user, 'Mem', "  Modules = @('PcMem.dll')", dll)
    writePlugin(user, 'NoModule', "  Modules = @('PcMem.dll')")
    const blocked = writePlugin(user, 'Blocked', "  Modules = @('PcMem.dll')", dll)
    writeFileSync(`${join(blocked, 'PcMem.dll')}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n')
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: shipped, pluginsPath: user })
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'plugins' && startup.length === 0) startup = e.plugins
    })
    const hello = waitFor(s, 'hello', 30000)
    const plugins = waitFor(s, 'plugins', 30000)
    await s.start()
    await hello
    await plugins
  }, 60000)

  afterAll(() => {
    s?.dispose()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // the compiled dll stays loaded in pwsh until it exits
    }
  })

  it('imports a plugin module in the session and the pool', async () => {
    const r = await s.request('run', { kind: 'typed', script: 'Get-PSProvider PcMem -ErrorAction Stop | Out-Null' })
    expect(r?.success).toBe(true)
    const listing = (await s.request('list', { path: 'Mem:\\' })) as Listing
    expect(listing.items.map((i) => i.n)).toEqual(expect.arrayContaining(['docs', 'hello.txt']))
  }, 30000)

  it('skips a plugin whose module is missing', () => {
    const p = startup.find((x) => x.name === 'NoModule')
    expect(p?.status).toBe('skipped')
    expect(p?.message).toContain('Module PcMem.dll not found')
  })

  it('skips a module with a Mark of the Web', () => {
    const p = startup.find((x) => x.name === 'Blocked')
    expect(p?.status).toBe('skipped')
    expect(p?.message).toContain('Unblock-File')
  })

  it('Test-PcPlugin reports providers', async () => {
    const json = await evaluate(`(Test-PcPlugin ${q(memDir)} 3>$null).Providers | ConvertTo-Json -Compress`)
    expect(JSON.parse(json)).toContain('PcMem')
  }, 30000)

  it('removes the drive of a disabled module plugin and brings it back', async () => {
    const probe = "try { Get-PSDrive Mem -ErrorAction Stop | Out-Null; 'yes' } catch { 'no' }"
    // Its content store goes too: jobs import only the modules of stores still registered.
    const store = "'{0}|{1}' -f [PwshCommander.Bridge.PcContentStores]::TryGet('PcMem', [ref]$null), @([PwshCommander.Bridge.PcContentStores]::ModulePaths).Count"
    expect(await evaluate(probe)).toBe('yes')
    expect(await evaluate(store)).toBe('True|1')
    await reload(['Mem'])
    expect(await evaluate(probe)).toBe('no')
    expect(await evaluate(store)).toBe('False|0')
    const drives = (await s.request('drives', {})) as { name: string }[]
    expect(drives.some((d) => d.name === 'Mem')).toBe(false)
    await reload([])
    expect(await evaluate(probe)).toBe('yes')
    expect(await evaluate(store)).toBe('True|1')
  }, 40000)
})
