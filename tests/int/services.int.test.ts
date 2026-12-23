// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Services plugin and Get-PcService.
import { cpSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, s, userDir, usePluginSession } from './pluginSession'
import type { DialogPreview, Listing } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  describe('Services (shipped)', () => {
    let copy = ''
    let elevated = false
    /** A command as the plugin types it: inside Invoke-PcAdmin unless the session is elevated. */
    const typed = (cmd: string): string => (elevated ? cmd : `Invoke-PcAdmin { ${cmd} }`)

    beforeAll(async () => {
      copy = join(userDir, 'Services')
      cpSync(resolve(testsDir, '../resources/plugins/Services'), copy, { recursive: true })
      const { def, plugins } = await reload()
      expect(plugins.find((p) => p.name === 'Services')).toMatchObject({ status: 'ok', source: 'user' })
      expect(def.errors.filter((e) => e.includes('Services'))).toEqual([])
      // The pool is replaced in the background: wait until it has the drive.
      for (let i = 0; i < 50; i++) {
        if (await s.request('list', { path: 'Svc:\\' }).then(() => true, () => false)) break
        await new Promise((r) => setTimeout(r, 200))
      }
      elevated = (await evaluate('Test-ServiceElevated')) === 'True'
    }, 60000)

    afterAll(async () => {
      rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      await reload()
    }, 30000)

    it('Get-PcService: every service with state, startup, account, process and dependencies', async () => {
      // The same services and states as Get-Service. The two lists are read one after the other, and a service can
      // start or stop in between, so a difference counts only when it is still there after a few tries.
      let same = ''
      for (let i = 0; i < 5; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 500))
        same = await evaluate(
          "$g = @{}; Get-Service | ForEach-Object { $g[$_.Name] = $_ }; $p = @(Get-PcService); " +
            "$d = @($p | Where-Object { -not $g[$_.Name] -or \"$($_.Status)\" -ne \"$($g[$_.Name].Status)\" }); " +
            "\"$($p.Count -eq $g.Count) [$(@($d | ForEach-Object { \"$($_.Name): $($_.Status), $($g[$_.Name].Status)\" }) -join '; ')]\"",
        )
        if (same === 'True []') break
      }
      expect(same).toBe('True []')
      const rpc = JSON.parse(
        await evaluate(
          "Get-PcService RpcSs -Detail | Select-Object Name, DisplayName, @{ n = 'Status'; e = { \"$($_.Status)\" } }, @{ n = 'StartType'; e = { \"$($_.StartType)\" } }, UserName, ProcessId, CanStop, BinaryPathName, Description, @{ n = 'Deps'; e = { $_.DependentServices.Count } } | ConvertTo-Json -Compress",
        ),
      ) as Record<string, unknown>
      expect(rpc).toMatchObject({ Name: 'RpcSs', Status: 'Running', StartType: 'Automatic', CanStop: false })
      expect(rpc.ProcessId).toBeGreaterThan(0)
      expect(rpc.UserName).toMatch(/NetworkService/i)
      expect(rpc.BinaryPathName).toMatch(/svchost\.exe/i)
      expect(String(rpc.Description).length).toBeGreaterThan(10)
      expect(rpc.Deps).toBeGreaterThan(0)
      // RequiredServices and DependentServices mirror each other.
      expect(await evaluate("$d = (Get-PcService RpcSs).DependentServices[0]; (Get-PcService $d).RequiredServices -contains 'RpcSs'")).toBe('True')
      // Wildcards, display names, an escaped literal name, case.
      expect(await evaluate("@(Get-PcService 'rpc*').Name -contains 'RpcSs'; (Get-PcService ([WildcardPattern]::Escape('rpcss'))).Name")).toBe('True\r\nRpcSs')
      expect(await evaluate("@(Get-PcService -DisplayName 'Remote Procedure Call (RPC)').Name")).toBe('RpcSs')
      expect(await evaluate("try { Get-PcService nosuchservice42 -ErrorAction Stop } catch { $_.FullyQualifiedErrorId }")).toMatch(/^NoServiceFoundForGivenName/)
      // Fast enough for a panel that re-lists every 3 s.
      const ms = Number(await evaluate('Start-Sleep -Milliseconds 400; (Measure-Command { Get-PcService }).TotalMilliseconds'))
      expect(ms).toBeLessThan(500)
    }, 30000)

    it('lists the services with their columns, format view and properties', async () => {
      const root = (await s.request('list', { path: 'Svc:\\' })) as Listing
      expect(root.pcDrive).toEqual({ name: 'Svc', ops: [], refresh: 3000 })
      expect(root.columns?.map((c) => c.name)).toEqual(['Display name', 'Status', 'Account'])
      const rpc = root.items.find((i) => i.n === 'RpcSs')
      expect(rpc).toMatchObject({ d: false })
      const cols = root.columns!.map((c) => c.name)
      expect(rpc!.c?.[cols.indexOf('Display name')]).toBe('Remote Procedure Call (RPC)')
      expect(rpc!.c?.[cols.indexOf('Status')]).toBe('Running · Auto')
      expect(rpc!.c?.[cols.indexOf('Account')]).toMatch(/^NetworkService$/i)
      expect(await evaluate("Test-Path -LiteralPath 'Svc:\\RpcSs'; Test-Path -LiteralPath 'Svc:\\nosuchservice42'; (Get-Item -LiteralPath 'Svc:\\rpcss').DisplayName")).toBe(
        'True\r\nFalse\r\nRemote Procedure Call (RPC)',
      )
      const fmt = (await s.request('list', { path: 'Svc:\\', format: true })) as Listing
      expect(fmt.format?.columns.map((c) => c.label)).toEqual(['Name', 'Display name', 'Status', 'Startup', 'Account', 'PID'])
      const head = (await s.request('read', { path: 'Svc:\\RpcSs', max: 65536 })) as { text: string; binary: boolean }
      expect(head.text).toMatch(/Startup type\s*: Automatic/)
      expect(head.text).toMatch(/Needed by\s*: \S/)
      expect(await evaluate("Get-ServiceName 'Svc:\\RpcSs', 'Svc:\\', 'x\\y', 'Spooler'")).toBe('RpcSs\r\nSpooler')
    }, 30000)

    it('stop and restart dialogs: the services, their running dependents and the command', async () => {
      let ev = waitFor(s, 'dialog')
      await s.request('run', { kind: 'silent', script: "Show-ServiceStopDialog 'Svc:\\RpcSs'" })
      let d = await ev
      expect(d).toMatchObject({ title: 'Stop Remote Procedure Call (RPC)', ok: 'Stop', preview: true })
      // RpcSs has running dependents: the checkbox starts on.
      expect(d.fields).toEqual([expect.objectContaining({ name: 'Dependents', type: 'bool', default: true })])
      let plan = (await s.request('dialogPreview', { dialog: d.id, values: { Dependents: false } })) as DialogPreview
      expect(plan.columns).toEqual(['Name', 'Display name', 'Status', 'Note'])
      // RpcSs itself does not accept a stop; without the checkbox each dependent makes the stop fail.
      expect(plan.rows[0].slice(0, 4)).toEqual(['RpcSs', 'Remote Procedure Call (RPC)', 'Running', 'does not accept a stop now'])
      expect(plan.rows.length).toBeGreaterThan(1)
      expect(plan.rows.slice(1).every((r) => r[0].startsWith('  ') && r[3] === 'depends on it: the stop fails')).toBe(true)
      plan = (await s.request('dialogPreview', { dialog: d.id, values: { Dependents: true } })) as DialogPreview
      expect(plan.rows.slice(1).every((r) => r[3] === 'depends on it: stopped too')).toBe(true)
      await s.request('dialogClose', { dialog: d.id })

      // The commands, without running them.
      expect(await evaluate("Get-ServiceStopCommand @{ Dependents = $false } (Get-ServiceItem 'Svc:\\RpcSs', 'Svc:\\nosuchservice42')")).toBe(typed("Stop-Service -Name 'RpcSs'"))
      expect(await evaluate("Get-ServiceStopCommand @{ Dependents = $true } (Get-ServiceItem 'Svc:\\RpcSs')")).toBe(typed("Stop-Service -Name 'RpcSs' -Force"))
      // Restart with dependents starts the ones that were running again.
      const restart = await evaluate("Get-ServiceStopCommand @{ Dependents = $true } (Get-ServiceItem 'Svc:\\RpcSs') -Restart")
      expect(restart).toMatch(
        elevated ? /^Restart-Service -Name 'RpcSs' -Force; Start-Service -Name '[^']+'/ : /^Invoke-PcAdmin \{ Restart-Service -Name 'RpcSs' -Force; Start-Service -Name '[^']+'.* \}$/,
      )
      expect(await evaluate("try { Get-ServiceStopCommand @{} @() } catch { $_.Exception.Message }")).toBe('No service selected.')

      ev = waitFor(s, 'dialog')
      await s.request('run', { kind: 'silent', script: "Show-ServiceStopDialog 'Svc:\\RpcSs' -Restart" })
      d = await ev
      expect(d).toMatchObject({ title: 'Restart Remote Procedure Call (RPC)', ok: 'Restart' })
      plan = (await s.request('dialogPreview', { dialog: d.id, values: { Dependents: true } })) as DialogPreview
      expect(plan.rows.slice(1).every((r) => r[3] === 'stopped, then started again')).toBe(true)
      await s.request('dialogClose', { dialog: d.id })
    }, 30000)

    it('startup type dialog, and the start command it registers', async () => {
      const ev = waitFor(s, 'dialog')
      await s.request('run', { kind: 'silent', script: "Show-ServiceStartupDialog 'Svc:\\RpcSs'" })
      const d = await ev
      expect(d).toMatchObject({ title: 'Startup type of Remote Procedure Call (RPC)', ok: 'Set' })
      expect(d.fields).toEqual([
        expect.objectContaining({ name: 'StartupType', type: 'choice', default: 'Automatic', options: ['Automatic', 'AutomaticDelayedStart', 'Manual', 'Disabled'] }),
      ])
      const plan = (await s.request('dialogPreview', { dialog: d.id, values: { StartupType: 'Manual' } })) as DialogPreview
      expect(plan.rows.map((r) => r.slice(0, 4))).toEqual([['RpcSs', 'Remote Procedure Call (RPC)', 'Automatic', 'Manual']])
      await s.request('dialogClose', { dialog: d.id })
      expect(await evaluate("Get-ServiceStartupCommand @{ StartupType = 'Disabled' } (Get-ServiceItem 'Svc:\\RpcSs', 'Svc:\\EventLog')")).toBe(
        typed("Set-Service -Name 'RpcSs', 'EventLog' -StartupType Disabled"),
      )
      expect(await evaluate("try { Get-ServiceStartupCommand @{ StartupType = 'Boot' } (Get-ServiceItem 'Svc:\\RpcSs') } catch { $_.Exception.Message }")).toBe('Unknown startup type: Boot.')
      // Start has no dialog: its command is typed as registered.
      const { def } = await reload()
      const start = def.commands.find((c) => c.name === 'svc-start')
      expect(start?.script).toBe(typed('Start-Service -Name (Get-ServiceName $selPaths)'))
    }, 60000)

    it('changes a startup type through the dialog (elevated sessions only)', async (ctx) => {
      if (!elevated) ctx.skip()
      const name = `pcTestSvc${process.pid}`
      await evaluate(`$null = New-Service -Name ${name} -BinaryPathName "$env:SystemRoot\\System32\\cmd.exe" -StartupType Manual -DependsOn RpcSs`)
      try {
        expect(await evaluate(`"$((Get-PcService ${name}).StartType)"; (Get-PcService RpcSs).DependentServices -contains '${name}'`)).toBe('Manual\r\nTrue')
        const ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-ServiceStartupDialog 'Svc:\\${name}'` })
        const d = await ev
        expect((await s.request('dialogOk', { dialog: d.id, values: { StartupType: 'Disabled' } }))?.success).toBe(true)
        expect(await evaluate(`"$((Get-PcService ${name}).StartType)"`)).toBe('Disabled')
        const listing = (await s.request('list', { path: 'Svc:\\' })) as Listing
        const cols = listing.columns!.map((c) => c.name)
        expect(listing.items.find((i) => i.n === name)?.c?.[cols.indexOf('Status')]).toBe('Stopped · Disabled')
      } finally {
        await evaluate(`Remove-Service -Name ${name}`)
      }
    }, 30000)
  })
})
