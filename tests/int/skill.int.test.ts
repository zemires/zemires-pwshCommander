// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the agent skill for writing plugins (skills/pwshcommander-plugins).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import type { DialogEvent, PcDialogValues } from '../../src/shared/protocol'
import { bridgeDir, testsDir, waitFor } from './helpers'
import { evaluate, makePlugin, reload, root as sessionRoot, s, usePluginSession } from './pluginSession'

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

describe('Install-PcSkill, Uninstall-PcSkill, Get-PcSkill', () => {
  usePluginSession()

  const NAME = 'pwshcommander-plugins'
  const source = resolve(testsDir, '../resources/skills', NAME)
  type Row = { Agents: string[]; Path: string; State: string; AppVersion: string | null; Action: string }
  type Manifest = { digest: string; files: Record<string, string>; appVersion?: string; bridge?: string }
  let home = ''
  let count = 0
  const claude = (): string => join(home, '.claude', 'skills')
  const agents = (): string => join(home, '.agents', 'skills')
  const copy = (): string => join(claude(), NAME)

  /** Every file below <dir>, with its content. */
  const tree = (dir: string): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .sort()
        .map((f) => [f.slice(dir.length + 1), readFileSync(f, 'latin1')]),
    )
  /** What is in a skills folder: our copy and nothing left over. */
  const only = (dir: string): string[] => readdirSync(dir)
  const manifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'skill.json'), 'utf8')) as Manifest

  /** Runs a command; its rows and errors. */
  async function run(command: string): Promise<{ rows: Row[]; errors: string[] }> {
    const script =
      '& { $e = $null; $rows = @(); $thrown = @(); ' +
      `try { $rows = @(${command} -ErrorAction SilentlyContinue -ErrorVariable e 6>$null) } catch { $thrown = @("$_") }; ` +
      'ConvertTo-Json -Depth 5 -Compress @{ rows = $rows; errors = @(@($e | ForEach-Object { "$_" }) + $thrown | Select-Object -Unique) } }'
    return JSON.parse(await evaluate(script)) as { rows: Row[]; errors: string[] }
  }
  const install = (args = '-Agent Claude'): ReturnType<typeof run> => run(`Install-PcSkill ${args}`)
  const state = async (): Promise<string> => (await run('Get-PcSkill')).rows[0].State

  /** Makes the installed copy one of an older app: another SKILL.md, with the hash and the digest to match. */
  function age(): void {
    const text = 'old instructions\n'
    writeFileSync(join(copy(), 'SKILL.md'), text)
    const m = manifest(copy())
    m.files['SKILL.md'] = createHash('sha256').update(text).digest('hex')
    m.digest = 'old'
    writeFileSync(join(copy(), 'skill.json'), JSON.stringify(m))
  }

  /** How many copies from this test's home are in the Recycle Bin. */
  const recycled = (): Promise<string> =>
    evaluate(
      `@((New-Object -ComObject Shell.Application).Namespace(10).Items() | Where-Object { $_.ExtendedProperty('System.Recycle.DeletedFrom') -eq ${q(claude())} }).Count`,
    )
  const beside = (name: string): string => join(claude(), `.${NAME}.${name}`)

  beforeAll(async () => {
    await evaluate('$env:PATH = "$env:SystemRoot\\System32"')
  })
  beforeEach(async () => {
    home = join(sessionRoot, `home-${++count}`)
    mkdirSync(home)
    await evaluate(`$env:PWSHCMD_TEST_HOME = ${q(home)}`)
  })

  it('finds the agents', async () => {
    const got = await run('Get-PcSkill')
    expect(got.errors).toEqual([])
    expect(got.rows).toMatchObject([
      { Agents: ['Claude'], Path: join(claude(), NAME), State: 'NotInstalled' },
      { Agents: ['Codex', 'Copilot', 'Gemini'], Path: join(agents(), NAME), State: 'NotInstalled' },
    ])
    const none = await run('Install-PcSkill')
    expect(none.rows).toEqual([])
    expect(none.errors[0]).toContain('-Agent')
    expect(none.errors[0]).toContain('-Path')
    expect(readdirSync(home)).toEqual([])

    mkdirSync(join(home, '.codex'))
    expect((await run('Install-PcSkill')).rows.map((r) => r.Path)).toEqual([join(agents(), NAME)])
    expect(existsSync(claude())).toBe(false)

    const bin = join(home, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'claude.cmd'), '')
    await evaluate(`$env:PATH += ${q(';' + bin)}`)
    try {
      expect((await run('Install-PcSkill')).rows).toMatchObject([{ Path: copy(), Action: 'Installed' }, { Action: 'None' }])
    } finally {
      await evaluate('$env:PATH = "$env:SystemRoot\\System32"')
    }
  }, 60000)

  it('installs every file', async () => {
    const r = await install()
    expect(r).toMatchObject({ errors: [], rows: [{ Agents: ['Claude'], Path: copy(), State: 'Current', Action: 'Installed' }] })
    const { 'skill.json': shipped, ...want } = tree(source)
    const { 'skill.json': own, ...got } = tree(copy())
    expect(got).toEqual(want)
    expect(JSON.parse(own)).toMatchObject({ ...(JSON.parse(shipped) as Manifest), bridge: bridgeDir })
    expect(only(claude())).toEqual([NAME])
    expect(await state()).toBe('Current')
  }, 60000)

  it('gives one row for a shared folder', async () => {
    const r = await install('-Agent Codex, Gemini')
    expect(r.rows).toMatchObject([{ Agents: ['Codex', 'Copilot', 'Gemini'], Action: 'Installed' }])
    expect(only(agents())).toEqual([NAME])
  }, 60000)

  it('leaves a current copy alone, but for the app version', async () => {
    await install()
    const before = statSync(join(copy(), 'SKILL.md')).mtimeMs
    await evaluate("$env:PWSHCMD_VERSION = '9.9.9'")
    try {
      const r = await install()
      expect(r.rows).toMatchObject([{ State: 'Current', Action: 'None', AppVersion: '9.9.9' }])
    } finally {
      await evaluate('$env:PWSHCMD_VERSION = $null')
    }
    expect(manifest(copy()).appVersion).toBe('9.9.9')
    expect(statSync(join(copy(), 'SKILL.md')).mtimeMs).toBe(before)
    expect(await state()).toBe('Current')
  }, 60000)

  it('updates an unedited old copy', async () => {
    await install()
    age()
    expect(await state()).toBe('Outdated')
    expect((await install()).rows).toMatchObject([{ State: 'Current', Action: 'Updated' }])
    expect(readFileSync(join(copy(), 'SKILL.md'))).toEqual(readFileSync(join(source, 'SKILL.md')))
    expect(only(claude())).toEqual([NAME])
  }, 60000)

  it.each([
    ['changed', () => writeFileSync(join(copy(), 'SKILL.md'), 'mine')],
    ['added', () => writeFileSync(join(copy(), 'references', 'mine.md'), 'mine')],
    ['missing', () => rmSync(join(copy(), 'LICENSE'))],
  ])('keeps an edited copy: a %s file', async (_what, edit) => {
    await install()
    edit()
    const before = tree(copy())
    expect(await state()).toBe('Edited')
    const r = await install()
    expect(r.rows).toMatchObject([{ State: 'Edited', Action: 'Refused' }])
    expect(r.errors[0]).toContain('-Force')
    expect(tree(copy())).toEqual(before)
    expect((await install('-Agent Claude -Force')).rows).toMatchObject([{ State: 'Current', Action: 'Replaced' }])
    expect(await recycled()).toBe('1')
    expect(await state()).toBe('Current')
    expect(only(claude())).toEqual([NAME])
  }, 60000)

  it('never touches a foreign folder or a link', async () => {
    const refused = async (): Promise<void> => {
      expect(await state()).toBe('Foreign')
      for (const c of ['Install', 'Uninstall']) {
        const r = await run(`${c}-PcSkill -Agent Claude -Force`)
        expect(r.rows, c).toMatchObject([{ State: 'Foreign', Action: 'Refused' }])
        expect(r.errors[0]).toContain(copy())
      }
    }
    mkdirSync(copy(), { recursive: true })
    writeFileSync(join(copy(), 'SKILL.md'), 'theirs')
    await refused()
    for (const broken of ['{ not json', '[]', '{"digest":"x"}', '{"digest":"x","files":{"SKILL.md":1}}']) {
      writeFileSync(join(copy(), 'skill.json'), broken)
      await refused()
      expect(tree(copy())).toEqual({ 'SKILL.md': 'theirs', 'skill.json': broken })
    }

    rmSync(copy(), { recursive: true })
    const real = join(home, 'real')
    cpSync(source, real, { recursive: true })
    const before = tree(real)
    symlinkSync(real, copy(), 'junction')
    await refused()
    expect(tree(real)).toEqual(before)

    // A link whose target is gone, and a link in our copy.
    rmSync(real, { recursive: true })
    await refused()
    rmSync(copy())
    await install()
    symlinkSync(home, join(copy(), 'link'), 'junction')
    expect(await state()).toBe('Edited')
  }, 60000)

  it('installs into -Path', async () => {
    const skills = join(home, "it's [x]", 'skills')
    const r = await install(`-Path ${q(skills)}`)
    expect(r).toMatchObject({ errors: [], rows: [{ Agents: [], Path: join(skills, NAME), Action: 'Installed' }] })
    expect(only(skills)).toEqual([NAME])
    const nested = await install(`-Path ${q(join(skills, NAME))}`)
    expect(nested.rows).toEqual([])
    expect(nested.errors[0]).toContain(NAME)
    expect(existsSync(join(skills, NAME, NAME))).toBe(false)
  }, 60000)

  it.each(['None', 'Read'])('keeps the old copy when a file is open (FileShare %s)', async (share) => {
    await install()
    age()
    const before = tree(copy())
    await evaluate(`$global:held = [IO.File]::Open(${q(join(copy(), 'SKILL.md'))}, 'Open', 'Read', '${share}')`)
    let r
    try {
      r = await install()
    } finally {
      await evaluate('$global:held.Dispose()')
    }
    expect(r.rows).toEqual([])
    expect(r.errors[0]).toContain(copy())
    expect(tree(copy())).toEqual(before)
    expect(only(claude())).toEqual([NAME])
  }, 60000)

  it('recovers from an interrupted install', async () => {
    await install()
    age()
    renameSync(copy(), beside('old'))
    mkdirSync(beside('new'))
    writeFileSync(join(beside('new'), '.incomplete'), '')
    writeFileSync(join(beside('new'), 'SKILL.md'), 'half')
    // Updated, not Installed: the old copy was put back first.
    expect(await install()).toMatchObject({ errors: [], rows: [{ State: 'Current', Action: 'Updated' }] })
    expect(only(claude())).toEqual([NAME])

    // Killed while the old copy was being deleted.
    mkdirSync(beside('old'))
    writeFileSync(join(beside('old'), '.incomplete'), '')
    writeFileSync(join(beside('old'), 'skill.json'), readFileSync(join(copy(), 'skill.json')))
    expect(await install()).toMatchObject({ errors: [], rows: [{ State: 'Current', Action: 'None' }] })
    expect(only(claude())).toEqual([NAME])
  }, 60000)

  it.each(['old', 'new'])('leaves what is not its own at its temporary name .%s', async (name) => {
    mkdirSync(beside(name), { recursive: true })
    writeFileSync(join(beside(name), 'notes.txt'), 'mine')
    const kept = (): void => expect(tree(beside(name))).toEqual({ 'notes.txt': 'mine' })
    expect((await run('Uninstall-PcSkill -Agent Claude')).rows).toMatchObject([{ State: 'NotInstalled', Action: 'None' }])
    kept()
    const r = await install()
    expect(r.rows).toEqual([])
    expect(r.errors[0]).toContain(beside(name))
    kept()
    expect(existsSync(copy())).toBe(false)

    // An edited copy the user put aside, beside a current one.
    rmSync(beside(name), { recursive: true })
    await install()
    cpSync(copy(), beside(name), { recursive: true })
    writeFileSync(join(beside(name), 'SKILL.md'), 'mine')
    expect((await install()).rows).toMatchObject([{ State: 'Current', Action: 'None' }])
    expect(readFileSync(join(beside(name), 'SKILL.md'), 'utf8')).toBe('mine')

    // A link.
    rmSync(beside(name), { recursive: true })
    symlinkSync(home, beside(name), 'junction')
    await install()
    expect(only(claude())).toContain(`.${NAME}.${name}`)
  }, 60000)

  it('keeps an edit made while it updates', async () => {
    await install()
    age()
    const done = install()
    // The new copy is being written: save an edit in the old one.
    while (!existsSync(join(beside('new'), 'SKILL.md'))) await new Promise((r) => setImmediate(r))
    for (let i = 0; i < 1000; i++) {
      try {
        writeFileSync(join(copy(), 'SKILL.md'), 'edited meanwhile')
        break
      } catch {
        await new Promise((r) => setTimeout(r, 1))
      }
    }
    await done
    expect(readFileSync(join(copy(), 'SKILL.md'), 'utf8')).toBe('edited meanwhile')
    expect(await state()).toBe('Edited')
    expect(only(claude())).toEqual([NAME])
  }, 60000)

  it('updates and removes a read-only copy', async () => {
    const readOnly = (): void => Object.keys(tree(copy())).forEach((f) => chmodSync(join(copy(), f), 0o444))
    await install()
    age()
    readOnly()
    expect(await install()).toMatchObject({ errors: [], rows: [{ Action: 'Updated' }] })
    expect(only(claude())).toEqual([NAME])
    readOnly()
    await evaluate("$env:PWSHCMD_VERSION = '9.9.9'")
    try {
      expect(await install()).toMatchObject({ errors: [], rows: [{ Action: 'None' }] })
    } finally {
      await evaluate('$env:PWSHCMD_VERSION = $null')
    }
    expect(manifest(copy()).appVersion).toBe('9.9.9')
    readOnly()
    expect(await run('Uninstall-PcSkill -Agent Claude')).toMatchObject({ errors: [], rows: [{ Action: 'Removed' }] })
    expect(only(claude())).toEqual([])
  }, 60000)

  it('waits for another terminal', async () => {
    const id = createHash('sha256').update(copy().toLowerCase()).digest('hex').slice(0, 16).toUpperCase()
    await evaluate(
      '$global:holder = [powershell]::Create().AddScript({ param($n) $m = [Threading.Mutex]::new($true, $n); Start-Sleep 13; $m.ReleaseMutex() })' +
        `.AddArgument(${q(`Local\\pwshCommander-skill-${id}`)}); $global:held = $global:holder.BeginInvoke(); Start-Sleep -Milliseconds 500`,
    )
    const r = await install()
    expect(r.rows).toEqual([])
    expect(r.errors[0]).toContain('another terminal')
    await evaluate('$null = $global:holder.EndInvoke($global:held); $global:holder.Dispose()')
    expect((await install()).rows).toMatchObject([{ Action: 'Installed' }])
  }, 60000)

  it('uninstalls', async () => {
    expect((await run('Uninstall-PcSkill -Agent Claude')).rows).toMatchObject([{ State: 'NotInstalled', Action: 'None' }])
    expect(readdirSync(home)).toEqual([])

    await install()
    expect((await run('Uninstall-PcSkill -Agent Claude')).rows).toMatchObject([{ State: 'NotInstalled', Action: 'Removed' }])
    expect(only(claude())).toEqual([])

    await install()
    age()
    expect((await run('Uninstall-PcSkill -Agent Claude')).rows).toMatchObject([{ Action: 'Removed' }])

    await install()
    const before = tree(copy())
    await evaluate(`$global:held = [IO.File]::Open(${q(join(copy(), 'SKILL.md'))}, 'Open', 'Read', 'Read')`)
    const busy = await run('Uninstall-PcSkill -Agent Claude')
    await evaluate('$global:held.Dispose()')
    expect(busy.rows).toEqual([])
    expect(busy.errors[0]).toContain(copy())
    expect(tree(copy())).toEqual(before)
    writeFileSync(join(copy(), 'SKILL.md'), 'mine')
    const kept = await run('Uninstall-PcSkill -Agent Claude')
    expect(kept.rows).toMatchObject([{ State: 'Edited', Action: 'Refused' }])
    expect(kept.errors[0]).toContain('-Force')
    expect(readFileSync(join(copy(), 'SKILL.md'), 'utf8')).toBe('mine')
    expect((await run('Uninstall-PcSkill -Agent Claude -Force')).rows).toMatchObject([{ Action: 'Removed' }])
    expect(await recycled()).toBe('1')

    await install('-Agent Claude, Codex')
    expect((await run('Uninstall-PcSkill')).rows.map((r) => r.Action)).toEqual(['Removed', 'Removed'])
    expect([...only(claude()), ...only(agents())]).toEqual([])
  }, 60000)

  it('writes nothing with -WhatIf', async () => {
    await install('-Agent Claude -WhatIf')
    expect(readdirSync(home)).toEqual([])
    await install()
    await run('Uninstall-PcSkill -WhatIf')
    expect(await state()).toBe('Current')
  }, 60000)

  it('installs only from the terminal session', async () => {
    const plugin = makePlugin(sessionRoot, 'Sneaky', {}, ['Install-PcSkill -Agent Claude', 'Uninstall-PcSkill'])
    const problems = await evaluate(`(Test-PcPlugin ${q(plugin)} 3>$null).Problems`)
    expect(problems).toContain("Install-PcSkill works only in the app's terminal.")
    expect(problems).toContain("Uninstall-PcSkill works only in the app's terminal.")
    expect(readdirSync(home)).toEqual([])
    const reads = makePlugin(sessionRoot, 'Reads', {}, ["if (@(Get-PcSkill).Count -ne 2) { throw 'no rows' }"])
    expect(await evaluate(`(Test-PcPlugin ${q(reads)} 3>$null).Problems.Count`)).toBe('0')
  }, 60000)

  describe('the dialog', () => {
    const show = async (): Promise<DialogEvent> => {
      const ev = waitFor(s, 'dialog')
      await s.request('run', { kind: 'silent', script: 'Show-PcSkillDialog' })
      return ev
    }
    const none = { Claude: false, Agents: false, Force: false }

    it('offers the two folders, the agents found ticked', async () => {
      mkdirSync(join(home, '.claude'))
      const d = await show()
      expect(d).toMatchObject({ title: 'Install plugin skill for AI agents', ok: 'Install', preview: true })
      expect(d.fields.map((f) => [f.name, f.type, f.default])).toEqual([
        ['Claude', 'bool', true],
        ['Agents', 'bool', false],
        ['Force', 'bool', false],
      ])
      await s.request('dialogClose', { dialog: d.id })
    }, 60000)

    it('previews the folders and their state', async () => {
      const d = await show()
      const preview = (): Promise<{ columns: string[]; rows: string[][]; states?: (string | null)[] } | null> => s.request('dialogPreview', { dialog: d.id, values: none })
      const cells = async (): Promise<unknown[]> => {
        const p = await preview()
        return [p?.rows[0][2], p?.states?.[0] ?? null]
      }
      expect(await preview()).toMatchObject({
        columns: ['Agents', 'Folder', 'State'],
        rows: [
          ['Claude Code', '~\\.claude\\skills', 'not installed'],
          ['Codex, Copilot, Gemini CLI', '~\\.agents\\skills', 'not installed'],
        ],
      })
      await install()
      expect(await cells()).toEqual(['up to date', null])
      age()
      expect(await cells()).toEqual(['outdated', null])
      writeFileSync(join(copy(), 'mine.md'), 'mine')
      expect(await cells()).toEqual(['edited', 'warning'])
      rmSync(join(copy(), 'skill.json'))
      expect(await cells()).toEqual(['not ours', 'warning'])
      await s.request('dialogClose', { dialog: d.id })
    }, 60000)

    it('types the command on OK', async () => {
      let typed = ''
      const on = (data: string): void => void (typed += data)
      const ok = async (values: PcDialogValues): Promise<string> => {
        const d = await show()
        typed = ''
        s.on('data', on)
        try {
          await s.request('dialogOk', { dialog: d.id, values })
        } finally {
          s.off('data', on)
        }
        // eslint-disable-next-line no-control-regex
        return typed.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      }
      expect(await ok({ Claude: true, Agents: true, Force: false })).toMatch(/Install-PcSkill -Agent Claude, Codex(?! -Force)/)
      expect(existsSync(copy())).toBe(true)
      expect(await ok({ Claude: false, Agents: true, Force: true })).toContain('Install-PcSkill -Agent Codex -Force')
      const d = await show()
      await expect(s.request('dialogOk', { dialog: d.id, values: { ...none, Force: true } })).rejects.toThrow('Tick at least one.')
      await s.request('dialogClose', { dialog: d.id })
    }, 60000)

    it('is in the palette', async () => {
      const { def } = await reload()
      expect(def.commands.find((c) => c.name === 'install-skill')).toMatchObject({ title: 'Install plugin skill for AI agents…', silent: true })
    }, 60000)
  })
})
