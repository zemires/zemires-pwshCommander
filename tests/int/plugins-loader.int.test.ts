// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): plugin discovery and loading: the listing pool, loader scope and safety, session options, the admin helper, the main session.
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { bridgeDir, waitFor } from './helpers'
import { discover, evaluate, fresh, makePlugin, probeLoads, reload, root, s, sessionPid, shippedDir, startupKeys, startupPlugins, userDir, usePluginSession } from './pluginSession'
import type { BridgeEvent, Listing, PcKeysDef, PluginInfo } from '../../src/shared/protocol'
import type { Discovered } from './pluginSession'

describe('plugins', () => {
  usePluginSession()

  describe('listing pool', () => {
    it('lists a plugin drive asked for right after start (a panel restored to it)', async () => {
      const shipped = join(root, 'early-shipped')
      makePlugin(shipped, 'Early', {}, ["Register-PcDrive Early -List { param($Path) [pscustomobject]@{ Name = 'one' } }"])
      const e = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: shipped, pluginsPath: join(root, 'early-none') })
      try {
        const hello = waitFor(e, 'hello', 30000)
        await e.start()
        await hello
        const listing = (await e.request('list', { path: 'Early:\\' })) as Listing
        expect(listing.items.map((i) => i.n)).toEqual(['one'])
      } finally {
        e.dispose()
      }
    }, 40000)

    it('lists without waiting once the plugins never arrived (init.ps1 stopped before loading them)', async () => {
      // A copy of the bridge whose init.ps1 fails where startup.ps1 would, before the plugins are published.
      const broken = join(root, 'bridge-broken')
      cpSync(bridgeDir, broken, { recursive: true })
      const init = join(broken, 'init.ps1')
      writeFileSync(init, readFileSync(init, 'utf8').replace('. $__pcLoadKeys\r\n', "throw 'startup.ps1 failed'\r\n").replace('. $__pcLoadKeys\n', "throw 'startup.ps1 failed'\n"))
      const e = new PwshSession({ bridgeDir: broken, cwd: root, cols: 120, rows: 30, shippedPluginsPath: join(root, 'none-s'), pluginsPath: join(root, 'none-u') })
      try {
        const hello = waitFor(e, 'hello', 30000)
        await e.start()
        await hello
        await e.request('list', { path: root }) // waits for the plugins, at most 15 s
        const t = Date.now()
        await e.request('list', { path: root })
        expect(Date.now() - t).toBeLessThan(5000)
      } finally {
        e.dispose()
      }
    }, 60000)

    it('loads plugins in pool runspaces', async () => {
      // The pool is replaced in the background after the plugins load: wait for its runspace.
      const here = (): string[][] =>
        probeLoads()
          .map((l) => l.split(' '))
          .filter(([pid]) => Number(pid) === sessionPid)
      for (let i = 0; i < 50 && here().length < 2; i++) {
        await s.request('list', { path: root })
        await new Promise((r) => setTimeout(r, 200))
      }
      const loads = here()
      // The main session and at least one pool runspace, each with its own runspace.
      expect(loads.length).toBeGreaterThanOrEqual(2)
      expect(new Set(loads.map(([, id]) => id)).size).toBeGreaterThanOrEqual(2)
    }, 20000)

    it('keeps idle runspaces open (a new one loads every plugin first)', async () => {
      // Read from the pool itself: PowerShell's idle cleanup only comes after 15 minutes.
      const interval = await evaluate(
        "$f = [Reflection.BindingFlags]'NonPublic, Public, Static, Instance'; " +
          "$l = [PwshCommander.Bridge.Engine].GetField('_lister', $f).GetValue($null); " +
          "$p = $l.GetType().GetField('_current', $f).GetValue($l); " +
          "$p.GetType().GetField('Runspaces', $f).GetValue($p).CleanupInterval.TotalMilliseconds",
      )
      expect(interval).toBe('-1')
    })

    it('pool keeps listing with a broken plugin', async () => {
      const l = await s.request('list', { path: shippedDir })
      expect(l.items.map((i) => i.n)).toEqual(expect.arrayContaining(['Probe', 'Rooted', 'Sample']))
    })

    it('reloading unchanged plugins keeps the pool; editing one replaces it', async () => {
      const count = (): number => probeLoads().filter((l) => Number(l.split(' ')[0]) === sessionPid).length
      // Let the pool settle (it may still be opening runspaces from an earlier reload).
      let last = -1
      while (last !== count()) {
        last = count()
        await s.request('list', { path: root })
        await new Promise((r) => setTimeout(r, 1000))
      }
      await reload()
      await new Promise((r) => setTimeout(r, 1500))
      await s.request('list', { path: root })
      // Only the main session loaded the plugins again.
      expect(count()).toBe(last + 1)
      writeFileSync(join(shippedDir, 'Probe', 'entry.ps1'), `${readFileSync(join(shippedDir, 'Probe', 'entry.ps1'), 'utf8')}\r\n# edited`)
      await reload()
      for (let i = 0; i < 50 && count() < last + 3; i++) {
        await s.request('list', { path: root })
        await new Promise((r) => setTimeout(r, 200))
      }
      expect(count()).toBeGreaterThanOrEqual(last + 3)
    }, 60000)

    it('reload during a listing', async () => {
      const big = join(root, 'big')
      mkdirSync(big)
      for (let i = 0; i < 4000; i++) writeFileSync(join(big, `f${i}.txt`), 'x')
      const listing = s.request('list', { path: big, format: true })
      // A changed plugin, so the reload replaces the pool.
      writeFileSync(join(shippedDir, 'Probe', 'entry.ps1'), `${readFileSync(join(shippedDir, 'Probe', 'entry.ps1'), 'utf8')}\r\n# again`)
      await reload()
      expect((await listing).items.length).toBe(4000)
      expect((await s.request('list', { path: root })).items.length).toBeGreaterThan(0)
    }, 60000)
  })

  describe('loader scope and safety', () => {
    /** Adds user plugins, reloads, runs `check`, then removes them and reloads again. */
    async function withPlugins(plugins: Record<string, string[]>, check: (r: { def: PcKeysDef; plugins: PluginInfo[] }) => Promise<void>): Promise<void> {
      const dirs = Object.entries(plugins).map(([name, entry]) => makePlugin(userDir, name, {}, entry))
      try {
        await check(await reload())
      } finally {
        for (const d of dirs) rmSync(d, { recursive: true, force: true })
        await reload()
      }
    }

    it('keeps aliases and drives a plugin creates; its plain variables stay private', async () => {
      await s.request('run', { kind: 'silent', script: "$global:pcShared = 'user'" })
      await withPlugins(
        {
          Scoped: [
            'Set-Alias pcScopedAlias Get-Date',
            'New-PSDrive -Name PcScopedDrive -PSProvider FileSystem -Root $PcPlugin.Dir | Out-Null',
            "$pcShared = 'plugin'",
            "$script:pcScopedKept = 'kept'",
          ],
        },
        async ({ def }) => {
          expect(def.errors).not.toEqual(expect.arrayContaining([expect.stringContaining('Scoped')]))
          expect(await evaluate('(Get-Alias pcScopedAlias).Definition')).toBe('Get-Date')
          expect(await evaluate('(Get-PSDrive PcScopedDrive).Root')).toBe(join(userDir, 'Scoped'))
          expect(await evaluate('$global:pcShared')).toBe('user')
          expect(await evaluate('$pcScopedKept')).toBe('kept')
        },
      )
    }, 30000)

    it('keeps aliases keys.ps1 defines, on reload too', async () => {
      const file = join(root, 'keys-alias.ps1')
      writeFileSync(file, 'Set-Alias pcKeysAlias Get-Location')
      await s.request('run', { kind: 'silent', script: `$global:__pcKeysPath = ${q(file)}; . $__pcLoadKeys` })
      try {
        expect(await evaluate('(Get-Alias pcKeysAlias).Definition')).toBe('Get-Location')
      } finally {
        await s.request('run', { kind: 'silent', script: "$global:__pcKeysPath = ''; . $__pcLoadKeys" })
      }
    }, 30000)

    it('refuses a file whose top level would exit or break out of the loader', async () => {
      await withPlugins(
        {
          ExitGuard: ['function Get-PcExitGuard { 1 }', 'if ($true) { exit }'],
          BreakOut: ['function Get-PcBreakOut { 1 }', 'break'],
          Fine: ['function Get-PcFine { 1 }', 'foreach ($i in 1, 2) { if ($i -eq 1) { continue }; break }', 'function Get-PcLoop { foreach ($x in 1) { break } }'],
        },
        async ({ def, plugins }) => {
          const errors = def.errors.join('\n')
          expect(errors).toMatch(/plugin ExitGuard \(entry\.ps1\): .*exit.*\(line 2\)/)
          expect(errors).toMatch(/plugin BreakOut \(entry\.ps1\): .*break.*\(line 2\)/)
          expect(errors).not.toMatch(/plugin Fine/)
          expect(await evaluate('[bool](Get-Command Get-PcExitGuard -ErrorAction Ignore)')).toBe('False')
          expect(await evaluate('[bool](Get-Command Get-PcBreakOut -ErrorAction Ignore)')).toBe('False')
          expect(await evaluate('Get-PcFine')).toBe('1')
          // The loader went on: plugins after them loaded, and the keys were published (this event).
          expect(plugins.map((p) => p.name)).toEqual(expect.arrayContaining(['Sample', 'Rooted']))
          expect(await evaluate('Get-PcRooted')).toBe(join(shippedDir, 'Rooted'))
        },
      )
    }, 30000)
  })

  describe('session options', () => {
    it('no plugins, no errors', async () => {
      const t = new PwshSession({
        bridgeDir,
        cwd: root,
        cols: 100,
        rows: 20,
        shippedPluginsPath: join(root, 'none-shipped'),
        pluginsPath: join(root, 'none-user'),
      })
      const plugins = waitFor(t, 'plugins', 30000)
      const keys = waitFor(t, 'keys', 30000)
      await t.start()
      try {
        expect((await plugins).plugins).toEqual([])
        expect((await keys).def.errors).toEqual([])
      } finally {
        t.dispose()
      }
    }, 40000)

    it("sends a loaded plugin's agent.md for the agent, cut at 8000 characters (API 1.15)", async () => {
      const short = makePlugin(userDir, 'AgentShort', { ApiVersion: '1.15' })
      writeFileSync(join(short, 'agent.md'), '# Short\r\nUse `Get-Short`.\r\n')
      const long = makePlugin(userDir, 'AgentLong', { ApiVersion: '1.15' })
      writeFileSync(join(long, 'agent.md'), 'x'.repeat(9000))
      try {
        const { plugins } = await reload()
        expect(plugins.find((p) => p.name === 'AgentShort')?.agent).toBe('# Short\nUse `Get-Short`.')
        expect(plugins.find((p) => p.name === 'AgentLong')?.agent).toBe(`${'x'.repeat(8000)}\n… [agent.md cut at 8000 characters]`)
        // A plugin without one sends none.
        expect(plugins.find((p) => p.name === 'Rooted')?.agent ?? null).toBeNull()
      } finally {
        rmSync(short, { recursive: true, force: true })
        rmSync(long, { recursive: true, force: true })
        await reload()
      }
    }, 60000)

    it('disabledPlugins reach the session', async () => {
      const t = new PwshSession({ bridgeDir, cwd: root, cols: 100, rows: 20, shippedPluginsPath: shippedDir, disabledPlugins: ['Sample', "it's"] })
      const plugins = waitFor(t, 'plugins', 30000)
      await t.start()
      try {
        const list = (await plugins).plugins
        expect(list.find((p) => p.name === 'Sample')?.status).toBe('disabled')
        expect(list.find((p) => p.name === 'Rooted')?.status).toBe('ok')
      } finally {
        t.dispose()
      }
    }, 40000)
  })

  describe('administrator helper', () => {
    it('loads plugins in the admin helper', async () => {
      const before = probeLoads().length
      const r = await s.request('run', { kind: 'typed', script: 'Invoke-PcAdmin { Get-Command Get-PcSample -ErrorAction Stop | Out-Null; "admin-ok" }' })
      expect(r?.success).toBe(true)
      const added = probeLoads().slice(before).map((l) => Number(l.split(' ')[0]))
      expect(added.some((pid) => pid !== sessionPid)).toBe(true)
      await s.request('run', { kind: 'typed', script: 'Stop-PcAdmin' })
    }, 60000)

    it('a reload that changes the loaded plugins ends the helper; one that does not keeps it', async () => {
      const started = waitFor(s, 'admin', 30000)
      expect((await s.request('run', { kind: 'typed', script: 'Invoke-PcAdmin { 1 }' }))?.success).toBe(true)
      expect((await started).running).toBe(true)
      let ended = false
      const on = (e: BridgeEvent): void => {
        if (e.t === 'admin' && !e.running) ended = true
      }
      s.on('event', on)
      await reload()
      expect(ended).toBe(false)
      const stop = waitFor(s, 'admin')
      await reload(['Probe'])
      expect((await stop).running).toBe(false)
      s.off('event', on)
      await reload()
    }, 60000)
  })

  describe('main session', () => {
    it('loads plugins in the main session after keys.ps1', async () => {
      expect(startupPlugins?.map((p) => [p.name, p.source, p.status])).toEqual([
        ['Broken', 'user', 'ok'],
        ['Probe', 'shipped', 'ok'],
        ['Rooted', 'shipped', 'ok'],
        ['Sample', 'shipped', 'ok'],
      ])
      expect(startupKeys?.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['zip', 'sample']))
      expect(await evaluate('Get-PcSample')).toBe('shipped')
      // A user plugin of the same name replaces the shipped one.
      makePlugin(userDir, 'Sample', {}, ["function Get-PcSample { 'user' }"])
      const { plugins } = await reload()
      expect(plugins.filter((p) => p.name === 'Sample').map((p) => [p.source, p.status])).toEqual([
        ['shipped', 'overridden'],
        ['user', 'ok'],
      ])
      expect(await evaluate('Get-PcSample')).toBe('user')
    }, 30000)

    it('reports plugin errors with file and line, other plugins still load', async () => {
      const errors = startupKeys!.errors.join('\n')
      expect(errors).toContain('plugin Broken (entry.ps1): boom (line 2)')
      expect(errors).toMatch(/plugin Broken \(entry\.ps1\): .*Ctrl\+Banana.* \(line 3\)/)
      expect(startupKeys!.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['afterBoom', 'sample']))
    })

    it('$PcPlugin is set while the entry runs', async () => {
      expect(await evaluate('Get-PcRooted')).toBe(join(shippedDir, 'Rooted'))
      expect(await evaluate('$null -eq $PcPlugin')).toBe('True')
    })
  })

  describe('discovery', () => {
    it('discovers shipped and user plugins, user overrides by name', async () => {
      const { shipped, user } = fresh()
      makePlugin(shipped, 'Sample', { Version: '1.0.0', Author: 'zemires', Description: 'A sample' })
      makePlugin(shipped, 'Other', {})
      makePlugin(user, 'sample', { Name: 'sample', Version: '2.0.0' })
      const r = await discover(shipped, user)
      expect(r.map((p) => [p.Name, p.Source, p.Status])).toEqual([
        ['Other', 'shipped', 'ok'],
        ['Sample', 'shipped', 'overridden'],
        ['sample', 'user', 'ok'],
      ])
      const u = r.find((p) => p.Source === 'user')!
      expect(u.Version).toBe('2.0.0')
      expect(u.Dir).toBe(join(user, 'sample'))
      expect(u.EntryScript).toBe(join(user, 'sample', 'entry.ps1'))
    })

    it('skips a plugin with a Mark of the Web', async () => {
      const { user } = fresh()
      const d = makePlugin(user, 'Downloaded', {}, ["'hi'"])
      writeFileSync(join(d, 'entry.ps1') + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n')
      const [p] = await discover(null, user)
      expect(p.Status).toBe('skipped')
      expect(p.Message).toContain('Unblock-File')
      expect(p.Message).toContain(d)
    })

    it('skips an incompatible ApiVersion', async () => {
      const { user } = fresh()
      makePlugin(user, 'Future', { ApiVersion: '2.0' })
      const [p] = await discover(null, user)
      expect(p.Status).toBe('skipped')
      expect(p.Message).toBe('needs plugin API 2; this app has 1.')
    })

    it('skips MinAppVersion above the app; dev builds skip the check', async () => {
      const { user } = fresh()
      makePlugin(user, 'New', { MinAppVersion: '9.0.0' })
      expect((await discover(null, user, [], '1.2.0'))[0]).toMatchObject({ Status: 'skipped', Message: 'needs pwshCommander 9.0.0 or later.' })
      expect((await discover(null, user, [], '0.0.0-dev'))[0].Status).toBe('ok')
      expect((await discover(null, user, [], ''))[0].Status).toBe('ok')
      expect((await discover(null, user, [], '9.1.0-beta.1'))[0].Status).toBe('ok')
    })

    it('skips bad manifests, ignores folders without one', async () => {
      const { user } = fresh()
      mkdirSync(join(user, 'NoManifest'), { recursive: true })
      const broken = join(user, 'Broken')
      mkdirSync(broken)
      writeFileSync(join(broken, 'plugin.psd1'), '@{ Name = ')
      makePlugin(user, 'NoEntry', { EntryScript: 'missing.ps1' })
      makePlugin(user, 'BadName', { Name: "bad name'" })
      makePlugin(user, 'NoApi', { ApiVersion: '' })
      const r = await discover(null, user)
      expect(r.map((p) => p.Dir).sort()).toEqual(['BadName', 'Broken', 'NoApi', 'NoEntry'].map((f) => join(user, f)))
      for (const p of r) expect(p.Status).toBe('skipped')
      const by = (f: string): Discovered => r.find((p) => p.Dir === join(user, f))!
      expect(by('Broken').Message).toMatch(/plugin\.psd1/)
      expect(by('NoEntry').Message).toMatch(/missing\.ps1/)
      expect(by('BadName').Message).toMatch(/Name/)
      expect(by('NoApi').Message).toMatch(/ApiVersion/)
    })

    it('marks disabled plugins, case-insensitive', async () => {
      const { shipped } = fresh()
      makePlugin(shipped, 'Other', {})
      makePlugin(shipped, 'Kept', {})
      const r = await discover(shipped, null, ['OTHER'])
      expect(r.map((p) => [p.Name, p.Status])).toEqual([
        ['Kept', 'ok'],
        ['Other', 'disabled'],
      ])
    })

    it('a junction loop or link inside a plugin folder does not break discovery', async () => {
      const { user } = fresh()
      const d = makePlugin(user, 'Linked', {})
      symlinkSync(d, join(d, 'loop'), 'junction')
      makePlugin(user, 'Neighbour', {})
      const r = await discover(null, user)
      expect(r.map((p) => [p.Name, p.Status])).toEqual([
        ['Linked', 'ok'],
        ['Neighbour', 'ok'],
      ])
    })

    it('missing folders give no plugins', async () => {
      expect(await discover(join(root, 'nope1'), join(root, 'nope2'))).toEqual([])
    })
  })
})
