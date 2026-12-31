// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the agent skill for writing plugins (skills/pwshcommander-plugins).
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bridgeDir, testsDir } from './helpers'
import { makePlugin } from './pluginSession'

describe('Test-Plugin.ps1: Test-PcPlugin outside the app', () => {
  const script = resolve(testsDir, '../skills/pwshcommander-plugins/scripts/Test-Plugin.ps1')
  const hashes = resolve(testsDir, '../docs/plugin-sample/Hashes')
  let root = ''
  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-skill-')))
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  /** Runs a script in a pwsh of its own, without anything a session of the app would set. */
  function run(file: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PWSHCMD_')))
    return spawnSync('pwsh', ['-NoProfile', '-File', file, ...args], { encoding: 'utf8', env })
  }
  const parse = (stdout: string): { Name: string; Status: string; Problems: string[] } => JSON.parse(stdout) as never

  it('accepts a good sample', () => {
    const r = run(script, hashes, '-Bridge', bridgeDir)
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(parse(r.stdout)).toMatchObject({ Name: 'Hashes', Status: 'ok', Problems: [], Commands: ['hashes-show', 'hashes-copy', 'hashes-verify'] })
  }, 60000)

  it('accepts the smallest plugin SKILL.md shows', () => {
    const md = readFileSync(resolve(script, '../../SKILL.md'), 'utf8').replaceAll('\r\n', '\n')
    const [psd1, ps1] = [...md.slice(md.indexOf('## Smallest plugin')).matchAll(/```powershell\n([\s\S]*?)```/g)].map((m) => m[1])
    const dir = join(root, 'MyPlugin')
    mkdirSync(dir)
    writeFileSync(join(dir, 'plugin.psd1'), psd1)
    writeFileSync(join(dir, 'MyPlugin.ps1'), ps1)
    const r = run(script, dir, '-Bridge', bridgeDir)
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(parse(r.stdout)).toMatchObject({ Name: 'MyPlugin', Commands: ['myplugin-copy-names'], MenuItems: ['Copy names'] })
  }, 60000)

  it('reports a broken plugin', () => {
    const r = run(script, makePlugin(root, 'Bad', {}, ["throw 'boom'"]), '-Bridge', bridgeDir)
    expect(r.status).toBe(1)
    expect(parse(r.stdout).Problems[0]).toContain('boom')
  }, 60000)

  it('writes only JSON to stdout, whatever the plugin prints', () => {
    const r = run(script, makePlugin(root, 'Loud', {}, ["Write-Host 'hi'", "'out'", "Write-Warning 'w'", "Write-Information 'i' -InformationAction Continue", "[Console]::WriteLine('console')"]), '-Bridge', bridgeDir)
    expect(parse(r.stdout).Name).toBe('Loud')
  }, 60000)

  it('takes paths with spaces, brackets and apostrophes', () => {
    const odd = join(root, "it's [x] y", 'Hashes')
    cpSync(hashes, odd, { recursive: true })
    const r = run(script, odd, '-Bridge', bridgeDir)
    expect(r.status, r.stderr).toBe(0)
  }, 60000)

  it('takes the bridge and the app version from skill.json', () => {
    const skill = join(root, 'skill [1]')
    mkdirSync(join(skill, 'scripts'), { recursive: true })
    cpSync(script, join(skill, 'scripts', 'Test-Plugin.ps1'))
    writeFileSync(join(skill, 'skill.json'), JSON.stringify({ digest: 'x', files: {}, bridge: bridgeDir, appVersion: '1.0.0' }))
    const r = run(join(skill, 'scripts', 'Test-Plugin.ps1'), makePlugin(root, 'Newer', { MinAppVersion: '2.0.0' }, ['$null = 1']))
    expect(r.status, r.stderr).toBe(1)
    expect(parse(r.stdout)).toMatchObject({ Status: 'skipped' })
    expect(parse(r.stdout).Problems[0]).toContain('2.0.0')
  }, 60000)

  it('says when it cannot check', () => {
    const none = run(script, hashes, '-Bridge', root)
    expect(none.status).toBe(2)
    expect(none.stderr).toContain('PwshCommander.Bridge.dll')
    const empty = join(root, 'empty')
    mkdirSync(empty)
    const r = run(script, empty, '-Bridge', bridgeDir)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('plugin.psd1')
    expect(r.stdout).toBe('')
  }, 60000)
})
