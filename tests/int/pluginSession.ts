// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Plugin packages: a session of its own per test file (usePluginSession), started with temporary shipped and user
// plugin folders holding Sample, Rooted, Probe (shipped) and Broken (user). Its state is exported as live bindings.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import type { BridgeEvent, PcKeysDef, PluginInfo } from '../../src/shared/protocol'
import { q } from '../../src/renderer/src/lib/ps'
import { PwshSession } from '../session'
import { bridgeDir, waitFor } from './helpers'

export let s: PwshSession
export let root: string
/** Everything the terminal printed since the start. */
export let out = ''
let n = 0

/** Writes <root>/<folder>/plugin.psd1 and the entry script; returns the plugin folder. */
export function makePlugin(parent: string, folder: string, manifest: Record<string, string>, entry: string[] = []): string {
  const d = join(parent, folder)
  mkdirSync(d, { recursive: true })
  const m = { EntryScript: 'entry.ps1', ApiVersion: '1.0', Version: '1.0.0', Name: folder, ...manifest }
  const body = Object.entries(m)
    .map(([k, v]) => `  ${k} = ${q(v)}`)
    .join('\r\n')
  writeFileSync(join(d, 'plugin.psd1'), `@{\r\n${body}\r\n}\r\n`)
  if (m.EntryScript === 'entry.ps1') writeFileSync(join(d, 'entry.ps1'), entry.join('\r\n'))
  return d
}

export interface Discovered {
  Name: string
  Version: string
  Dir: string
  EntryScript: string
  Source: string
  Status: string
  Message: string | null
}

/** Plugins.Discover run in the session, its result read back as JSON. */
export async function discover(shipped: string | null, user: string | null, disabled: string[] = [], app = '1.2.0'): Promise<Discovered[]> {
  const file = join(root, `discover-${++n}.json`)
  const arg = (v: string | null): string => (v === null ? '$null' : q(v))
  const script = `ConvertTo-Json -Depth 4 -InputObject @([PwshCommander.Bridge.Plugins]::Discover(${arg(shipped)}, ${arg(user)}, @(${disabled.map(q).join(', ')}), ${q(app)})) | Set-Content -LiteralPath ${q(file)}`
  await s.request('run', { kind: 'silent', script })
  return JSON.parse(readFileSync(file, 'utf8')) as Discovered[]
}

export const fresh = (): { shipped: string; user: string } => {
  const d = join(root, `case-${++n}`)
  return { shipped: join(d, 'shipped'), user: join(d, 'user') }
}

export let shippedDir: string
export let userDir: string
export let startupKeys: PcKeysDef | null = null
export let startupPlugins: PluginInfo[] | null = null

/** Reloads keys.ps1 and the plugins; resolves with the keys and plugins events it sends. */
export async function reload(disabled: string[] = []): Promise<{ def: PcKeysDef; plugins: PluginInfo[] }> {
  const keys = waitFor(s, 'keys')
  const plugins = waitFor(s, 'plugins')
  const t0 = Date.now()
  await s.request('run', { kind: 'silent', script: `$global:__pcDisabledPlugins = @(${disabled.map(q).join(', ')}); . $__pcLoadKeys` })
  const t1 = Date.now()
  try {
    return { def: (await keys).def, plugins: (await plugins).plugins }
  } catch (e) {
    throw new Error(`${(e as Error).message} (the reload request took ${t1 - t0} ms); terminal:\n${out.slice(-3000)}`)
  }
}

/** Runs PowerShell silently in the session and returns what it wrote, trimmed. */
export async function evaluate(expr: string): Promise<string> {
  const file = join(root, `eval-${++n}.txt`)
  await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
  return readFileSync(file, 'utf8').trim()
}

export let sessionPid = 0
/** Lines "<pid> <runspace id>" the Probe plugin wrote, one per place that loaded it. */
export const probeLoads = (): string[] =>
  existsSync(join(shippedDir, 'Probe', 'loads.txt'))
    ? readFileSync(join(shippedDir, 'Probe', 'loads.txt'), 'utf8').split(/\r?\n/).filter(Boolean)
    : []

/** Starts the file's session before its tests and disposes it after them. */
export function usePluginSession(): void {
  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-plugins-')))
    shippedDir = join(root, 'shipped')
    userDir = join(root, 'user')
    makePlugin(shippedDir, 'Sample', {}, ["function Get-PcSample { 'shipped' }", 'Add-PcCommand sample { Get-PcSample }'])
    makePlugin(shippedDir, 'Rooted', {}, ['$script:pcRootedDir = $PcPlugin.Dir', 'function Get-PcRooted { $pcRootedDir }'])
    makePlugin(shippedDir, 'Probe', {}, ['Add-Content -LiteralPath (Join-Path $PcPlugin.Dir loads.txt) "$PID $([runspace]::DefaultRunspace.InstanceId)"'])
    makePlugin(userDir, 'Broken', {}, ['function Get-PcBroken { 1 }', "throw 'boom'", 'Set-PcKey Ctrl+Banana copy', 'Add-PcCommand afterBoom { 1 }'])
    // Invoke-PcAdmin starts its helper without a UAC prompt.
    process.env.PWSHCMD_ADMIN_NOELEVATE = '1'
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: shippedDir, pluginsPath: userDir })
    s.on('data', (d: string) => (out += d))
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'keys' && !startupKeys) startupKeys = e.def
      if (e.t === 'plugins' && !startupPlugins) startupPlugins = e.plugins
    })
    const hello = waitFor(s, 'hello', 30000)
    const keys = waitFor(s, 'keys', 30000)
    await s.start()
    sessionPid = (
      await hello.catch((e: Error) => {
        throw new Error(`${e.message}\n--- terminal output ---\n${out}`)
      })
    ).pid
    await keys
  }, 40000)

  afterAll(() => s?.dispose())
}
