// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Ports plugin and Get-PcPort. It opens its own sockets (in this
// process, a node, and in a child) and assumes no others, except those every Windows has.
import { spawn, type ChildProcess } from 'node:child_process'
import { createSocket, type Socket as UdpSocket } from 'node:dgram'
import { cpSync, rmSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { DialogPreview, Listing } from '../../src/shared/protocol'

const me = `${basename(process.execPath, '.exe')} (${process.pid})`

const listen = (server: Server, port: number, host: string): Promise<number> =>
  new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen({ port, host }, () => ok((server.address() as AddressInfo).port))
  })

/** A child node that listens on two free ports (localhost, all addresses); its first line names them. */
async function listener(): Promise<{ child: ChildProcess; pid: number; ports: [number, number] }> {
  const code = `const n = require('net'); const a = n.createServer(), b = n.createServer();
    a.listen(0, '127.0.0.1', () => b.listen(0, '0.0.0.0', () => console.log(a.address().port + ' ' + b.address().port)))`
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  const line = await new Promise<string>((ok, fail) => {
    child.once('error', fail)
    child.stdout!.once('data', (d: Buffer) => ok(d.toString()))
  })
  return { child, pid: child.pid!, ports: line.trim().split(' ').map(Number) as [number, number] }
}

describe('plugins', () => {
  usePluginSession()

  describe('Ports (shipped)', () => {
    const copies: string[] = []
    const servers: Server[] = []
    const children: ChildProcess[] = []
    let client: Socket
    let udp: UdpSocket
    /** A port this process listens on, on localhost over IPv4 and IPv6. */
    let port = 0
    let udpPort = 0
    let clientPort = 0

    const install = (name: string): void => {
      const copy = join(userDir, name)
      cpSync(resolve(testsDir, '../resources/plugins', name), copy, { recursive: true })
      copies.push(copy)
    }
    const list = async (path: string, format = false): Promise<Listing> => (await s.request('list', { path, format })) as Listing
    const cell = (l: Listing, name: string, column: string): string | undefined =>
      l.items.find((i) => i.n === name)?.c?.[l.columns!.findIndex((c) => c.name === column)]

    beforeAll(async () => {
      const v4 = createServer()
      const v6 = createServer()
      servers.push(v4, v6)
      port = await listen(v4, 0, '127.0.0.1')
      await listen(v6, port, '::1')
      client = connect(port, '127.0.0.1')
      await new Promise((ok) => client.once('connect', ok))
      clientPort = client.localPort!
      udp = createSocket('udp4')
      await new Promise<void>((ok) => udp.bind(0, '127.0.0.1', ok))
      udpPort = udp.address().port

      install('Ports')
      const { def, plugins } = await reload()
      expect(plugins.find((p) => p.name === 'Ports')).toMatchObject({ status: 'ok', source: 'user' })
      expect(def.errors.filter((e) => e.includes('Ports'))).toEqual([])
      // The pool is replaced in the background: wait until it has the drive.
      for (let i = 0; i < 50; i++) {
        if (await list('Ports:\\').then(() => true, () => false)) break
        await new Promise((r) => setTimeout(r, 200))
      }
    }, 60000)

    afterAll(async () => {
      client?.destroy()
      udp?.close()
      for (const x of servers) x.close()
      for (const c of children) c.kill()
      for (const c of copies) rmSync(c, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      await reload()
    }, 30000)

    it('Get-PcPort: listeners, connections and UDP sockets with their process and services', async () => {
      const show = "ForEach-Object { \"$($_.Protocol) $($_.LocalAddress) $($_.RemoteAddress) $($_.RemotePort) $($_.State) $($_.ProcessId) $($_.ProcessName)\" }"
      const mine = `${process.pid} ${basename(process.execPath, '.exe')}`
      expect((await evaluate(`Get-PcPort ${port} -State Listen | ${show} | Sort-Object`)).split('\r\n').sort()).toEqual(
        [`Tcp 127.0.0.1  0 Listen ${mine}`, `Tcp ::1  0 Listen ${mine}`].sort(),
      )
      expect(await evaluate(`Get-PcPort ${clientPort} -ProcessId ${process.pid} | ${show}`)).toBe(`Tcp 127.0.0.1 127.0.0.1 ${port} Established ${mine}`)
      expect(await evaluate(`Get-PcPort ${udpPort} -Protocol Udp | ${show}`)).toBe(`Udp 127.0.0.1  0  ${mine}`)
      expect(await evaluate(`(Get-PcPort ${port} -State Listen)[0].Path`)).toMatch(/\.exe$/i)
      // The RPC endpoint mapper: every Windows has it, in a svchost.
      expect(await evaluate("(Get-PcPort 135 -State Listen)[0] | ForEach-Object { \"$($_.ProcessName) $($_.Services -contains 'RpcSs')\" }")).toBe('svchost True')
      // A port nobody uses is no error.
      const free = createServer()
      const unused = await listen(free, 0, '127.0.0.1')
      await new Promise((ok) => free.close(ok))
      expect(await evaluate(`@(Get-PcPort ${unused} -State Listen -ErrorAction Stop).Count`)).toBe('0')
      const ms = Number(await evaluate('$null = Get-PcPort; (Measure-Command { Get-PcPort }).TotalMilliseconds'))
      expect(ms).toBeLessThan(500)
    }, 30000)

    it('writes the IPv4 client of a dual-stack socket as IPv4', async () => {
      const dual = createServer()
      servers.push(dual)
      const p = await listen(dual, 0, '::')
      const c = connect(p, '127.0.0.1')
      await new Promise((ok) => c.once('connect', ok))
      expect(await evaluate(`Get-PcPort ${p} -State Established | ForEach-Object { "$($_.AddressFamily) $($_.RemoteAddress)" }`)).toBe('InterNetwork 127.0.0.1')
      c.destroy()
    }, 30000)

    it('lists listeners, connections and UDP, one item per port and process', async () => {
      const top = await list('Ports:\\')
      expect(top.pcDrive).toEqual({ name: 'Ports', ops: [], refresh: 2000 })
      expect(top.columns?.map((c) => c.name)).toEqual(['Address', 'State', 'Service'])
      expect(top.items.filter((i) => i.d).map((i) => i.n)).toEqual(['Connections', 'UDP'])
      // IPv4 and IPv6 are one item.
      expect(top.items.filter((i) => i.n.startsWith(`${port} `)).map((i) => i.n)).toEqual([`${port} ${me}`])
      expect(cell(top, `${port} ${me}`, 'Address')).toBe('localhost')
      expect(cell(top, `${port} ${me}`, 'State')).toBe('Listen')
      const rpc = top.items.find((i) => i.n.startsWith('135 svchost ('))!
      expect(cell(top, rpc.n, 'Address')).toBe('all')
      expect(cell(top, rpc.n, 'Service')).toContain('RpcSs')

      const connections = await list('Ports:\\Connections')
      expect(cell(connections, `${clientPort}-${port} ${me}`, 'State')).toBe('Established')
      expect(connections.items.some((i) => i.n.endsWith('(0)'))).toBe(false)
      const udps = await list('Ports:\\UDP')
      expect(cell(udps, `${udpPort} ${me}`, 'Address')).toBe('localhost')

      const fmt = await list('Ports:\\', true)
      expect(fmt.format?.columns.map((c) => c.label)).toEqual(['Name', 'Protocol', 'Local', 'Remote', 'State', 'PID', 'Service', 'User', 'Path'])
      const head = (await s.request('read', { path: `Ports:\\${port} ${me}`, max: 65536 })) as { text: string }
      expect(head.text).toMatch(new RegExp(`Local\\s*: .*127\\.0\\.0\\.1:${port}`))
      expect(head.text).toMatch(/Command line\s*: \S/)
    }, 30000)

    it('resolves a path only while the socket is open and the process has that name', async () => {
      const server = createServer()
      const p = await listen(server, 0, '127.0.0.1')
      const test = (path: string): Promise<string> => evaluate(`Test-Path -LiteralPath 'Ports:\\${path}'`)
      expect(await test(`${p} ${me}`)).toBe('True')
      expect(await test(`${p} notme (${process.pid})`)).toBe('False')
      expect(await test(`UDP\\${p} ${me}`)).toBe('False')
      expect(await test(`99999 ${me}`)).toBe('False')
      expect(await test('Connections')).toBe('True')
      await new Promise((ok) => server.close(ok))
      expect(await test(`${p} ${me}`)).toBe('False')
      // Killing is a command of its own; Remove-Item closes no port.
      expect(await evaluate(`try { Remove-Item -LiteralPath 'Ports:\\${port} ${me}' -Force -ErrorAction Stop } catch { 'refused' }`)).toBe('refused')
    }, 30000)

    it('names a socket whose process has exited, and marks what is open beyond this computer', async () => {
      const item = (local: string[], name: string): string =>
        `ConvertTo-PortItem 'x' @(${local.map((a) => `[pscustomobject]@{ Protocol = 'Tcp'; LocalAddress = '${a}'; LocalPort = 80; RemoteAddress = ''; State = 'Listen'; ProcessId = 7; ProcessName = '${name}' }`).join(', ')})`
      expect(await evaluate(`(${item(['127.0.0.1', '::1'], 'a')}).Exposed; (${item(['127.0.0.1', '0.0.0.0'], 'a')}).Exposed; (${item(['fe80::1%4'], 'a')}).Local`)).toBe(
        'False\r\nTrue\r\n[fe80::1%4]:80',
      )
      const fake = "function Get-PcPort { [pscustomobject]@{ Protocol = 'Tcp'; LocalAddress = '::'; LocalPort = 80; RemoteAddress = ''; State = 'Listen'; ProcessId = 7; ProcessName = '' } }"
      expect(await evaluate(`& { ${fake}; (Get-PortItem '').Name }`)).toBe('80 unknown (7)')
    }, 30000)

    it('kills through its dialog, which shows every port the process loses', async () => {
      const { child, pid, ports } = await listener()
      children.push(child)
      const name = `${basename(process.execPath, '.exe')} (${pid})`
      const ev = waitFor(s, 'dialog')
      // Two ports of one process: one process to kill.
      await s.request('run', { kind: 'silent', script: `Show-PortKillDialog 'Ports:\\${ports[0]} ${name}', 'Ports:\\${ports[1]} ${name}'` })
      const d = await ev
      expect(d).toMatchObject({ title: `Kill ${name}`, ok: 'Kill', preview: true })
      const plan = (await s.request('dialogPreview', { dialog: d.id, values: { Connections: true } })) as DialogPreview
      expect(plan.columns).toEqual(['Name', 'PID', 'Address', 'State', 'Note'])
      expect(plan.rows[0].slice(0, 2)).toEqual([basename(process.execPath, '.exe'), String(pid)])
      expect(plan.rows.slice(1).map((r) => [r[0], r[2]])).toEqual(
        [
          [ports[0], 'localhost'],
          [ports[1], 'all'],
        ]
          .sort((a, b) => Number(a[0]) - Number(b[0]))
          .map(([p, a]) => [`  TCP ${p}`, a]),
      )
      const gone = new Promise((ok) => child.once('exit', ok))
      expect((await s.request('dialogOk', { dialog: d.id, values: { Connections: true } }))?.success).toBe(true)
      await gone
      const after = await list('Ports:\\')
      expect(after.items.some((i) => i.n.endsWith(name))).toBe(false)
    }, 30000)

    it('refuses System, leaves it out next to others, and warns about services', async () => {
      const item = (id: number, name: string, services = ''): string => `[pscustomobject]@{ ProcessId = ${id}; ProcessName = '${name}'; Services = @(${services}) }`
      expect(await evaluate(`Get-PortKillCommand @((${item(4, 'System')}), (${item(77, 'a')}), (${item(77, 'a')}), (${item(78, 'b')}))`)).toBe('Stop-Process -Id 77, 78 -Force')
      expect(await evaluate(`try { Get-PortKillCommand @(${item(4, 'System')}) } catch { $_.Exception.Message }`)).toBe('No process to kill.')
      const rows = `Get-PortKillPlan @{ Connections = $false } @((${item(4, 'System')}), (${item(999999998, 'svc', "'RpcSs'")})) | ForEach-Object { "$($_.Name): $($_.PcState)" }`
      expect(await evaluate(rows)).toBe('System: muted\r\nsvc: warning')
      // Every Windows with file sharing has System on 445; where it is off there is nothing to refuse.
      if ((await evaluate("Test-Path -LiteralPath 'Ports:\\445 System (4)'")) === 'True')
        expect(await evaluate("try { Show-PortKillDialog 'Ports:\\445 System (4)' } catch { $_.Exception.Message }")).toMatch(/cannot be killed/)
      expect(await evaluate("try { Show-PortKillDialog 'Ports:\\Connections' } catch { $_.Exception.Message }")).toBe('No open port selected.')
    }, 30000)

    it('goes to the process in the other panel, when there is a Proc: drive', async () => {
      const path = `Ports:\\${port} ${me}`
      expect(await evaluate(`try { Show-PortProcess '${path}' } catch { $_.Exception.Message }`)).toMatch(/turn on the plugin Processes/)
      install('Processes')
      await reload()
      s.setSelection({ dir: 'Ports:\\', provider: 'PcScript', selected: [], cursor: path }, { dir: root, provider: 'FileSystem', selected: [], cursor: null })
      const sel = waitFor(s, 'select')
      await s.request('run', { kind: 'typed', script: 'Show-PortProcess $selPaths' })
      expect(await sel).toMatchObject({ side: 'other', dir: 'Proc:\\All', names: [me] })
    }, 60000)
  })
})
