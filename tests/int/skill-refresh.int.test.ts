// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The refresh of installed skill copies after an app update (AgentSkill.Refresh): runs in the background when a
// session connects, so each test prepares a home folder and starts a session of its own.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { BridgeEvent } from '../../src/shared/protocol'
import { PwshSession } from '../session'
import { bridgeDir, testsDir, waitFor } from './helpers'

const NAME = 'pwshcommander-plugins'
const source = resolve(testsDir, '../resources/skills', NAME)
type Manifest = { digest: string; files: Record<string, string>; appVersion?: string; bridge?: string; toldFor?: string }

describe('refreshing the skill after an app update', () => {
  const testHome = process.env.PWSHCMD_TEST_HOME
  let root = ''
  let home = ''
  let count = 0
  const sessions: PwshSession[] = []
  const claude = (): string => join(home, '.claude', 'skills')
  const agents = (): string => join(home, '.agents', 'skills')
  const copy = (skills = claude()): string => join(skills, NAME)
  const manifest = (skills = claude()): Manifest => JSON.parse(readFileSync(join(copy(skills), 'skill.json'), 'utf8')) as Manifest
  const shipped = (): Manifest => JSON.parse(readFileSync(join(source, 'skill.json'), 'utf8')) as Manifest
  const skillMd = (skills = claude()): string => readFileSync(join(copy(skills), 'SKILL.md'), 'utf8')
  const tree = (dir: string): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .sort()
        .map((f) => [f.slice(dir.length + 1), readFileSync(f, 'latin1')]),
    )

  /** A copy as app <appVersion> installed it; <old>: with another SKILL.md and digest than this build's. */
  function place(skills: string, appVersion: string, old: boolean): void {
    cpSync(source, copy(skills), { recursive: true })
    const m: Manifest = { ...shipped(), appVersion, bridge: bridgeDir }
    if (old) {
      const text = 'old instructions\n'
      writeFileSync(join(copy(skills), 'SKILL.md'), text)
      m.files['SKILL.md'] = createHash('sha256').update(text).digest('hex')
      m.digest = 'old'
    }
    writeFileSync(join(copy(skills), 'skill.json'), JSON.stringify(m))
  }

  async function until(what: string, ok: () => boolean): Promise<void> {
    for (const end = Date.now() + 30000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      try {
        if (ok()) return
      } catch {
        // A file is just being replaced.
      }
    }
    throw new Error(`timeout waiting for ${what}`)
  }

  /** Starts a session of app <appVersion>; the skill and log events it sends. */
  async function start(appVersion?: string): Promise<{ s: PwshSession; told: string[][]; logs: Extract<BridgeEvent, { t: 'log' }>[] }> {
    process.env.PWSHCMD_TEST_HOME = home
    const s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: join(root, 'no-shipped-plugins'), appVersion })
    sessions.push(s)
    const told: string[][] = []
    const logs: Extract<BridgeEvent, { t: 'log' }>[] = []
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'skill') told.push(e.outdated)
      if (e.t === 'log') logs.push(e)
    })
    const hello = waitFor(s, 'hello', 30000)
    await s.start()
    await hello
    return { s, told, logs }
  }

  /**
   * Starts a session and waits until its refresh is over: ~\.agents is looked at after ~\.claude, so an old copy put
   * there that became current says so. An event would follow at once.
   */
  async function refreshed(appVersion: string): Promise<string[][]> {
    rmSync(join(home, '.agents'), { recursive: true, force: true })
    place(agents(), '1.0.0', true)
    const { told } = await start(appVersion)
    await until('the refresh', () => manifest(agents()).digest === shipped().digest && readdirSync(agents()).length === 1)
    await new Promise((r) => setTimeout(r, 300))
    return told
  }

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-refresh-')))
  })
  beforeEach(() => {
    home = join(root, `home-${++count}`)
    mkdirSync(home)
  })
  afterEach(() => sessions.splice(0).forEach((s) => s.dispose()))
  afterAll(() => {
    process.env.PWSHCMD_TEST_HOME = testHome
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('replaces an unedited old copy', async () => {
    place(claude(), '1.1.0', true)
    expect(await refreshed('1.2.0')).toEqual([])
    const { 'skill.json': _own, ...got } = tree(copy())
    const { 'skill.json': _shipped, ...want } = tree(source)
    expect(got).toEqual(want)
    expect(manifest()).toEqual({ ...shipped(), appVersion: '1.2.0', bridge: bridgeDir })
    expect(readdirSync(claude())).toEqual([NAME])
  }, 60000)

  it.each([false, true])('only rewrites skill.json for a new app version (edited: %s)', async (edited) => {
    place(claude(), '1.1.0', false)
    if (edited) writeFileSync(join(copy(), 'SKILL.md'), 'mine')
    const before = statSync(join(copy(), 'SKILL.md')).mtimeMs
    const text = skillMd()
    expect(await refreshed('1.2.0')).toEqual([])
    expect(manifest()).toEqual({ ...shipped(), appVersion: '1.2.0', bridge: bridgeDir })
    expect(statSync(join(copy(), 'SKILL.md')).mtimeMs).toBe(before)
    expect(skillMd()).toBe(text)
    expect(readdirSync(claude())).toEqual([NAME])
  }, 60000)

  it('does not write a copy that is up to date', async () => {
    place(claude(), '1.2.0', false)
    const before = statSync(join(copy(), 'skill.json')).mtimeMs
    await refreshed('1.2.0')
    expect(statSync(join(copy(), 'skill.json')).mtimeMs).toBe(before)
  }, 60000)

  it('keeps an edited old copy and tells once per app version', async () => {
    place(claude(), '1.1.0', true)
    writeFileSync(join(copy(), 'SKILL.md'), 'mine')
    const { 'skill.json': _, ...before } = tree(copy())
    expect(await refreshed('1.2.0')).toEqual([[claude()]])
    const { 'skill.json': _after, ...after } = tree(copy())
    expect(after).toEqual(before)
    // It is still the copy of 1.1.0.
    expect(manifest()).toMatchObject({ digest: 'old', appVersion: '1.1.0', toldFor: '1.2.0' })
    expect(await refreshed('1.2.0')).toEqual([])
    expect(await refreshed('1.3.0')).toEqual([[claude()]])
  }, 120000)

  it.each(['nothing', 'a foreign folder'])('creates nothing: %s there', async (what) => {
    if (what !== 'nothing') {
      mkdirSync(copy(), { recursive: true })
      writeFileSync(join(copy(), 'SKILL.md'), 'theirs')
    }
    expect(await refreshed('1.2.0')).toEqual([])
    if (what === 'nothing') expect(existsSync(join(home, '.claude'))).toBe(false)
    else expect(tree(claude())).toEqual({ [join(NAME, 'SKILL.md')]: 'theirs' })
  }, 60000)

  it('puts an interrupted copy back', async () => {
    place(claude(), '1.1.0', true)
    renameSync(copy(), join(claude(), `.${NAME}.old`))
    expect(await refreshed('1.2.0')).toEqual([])
    expect(manifest()).toMatchObject({ digest: shipped().digest, appVersion: '1.2.0' })
    expect(readdirSync(claude())).toEqual([NAME])
  }, 60000)

  it('puts an interrupted copy back that was edited meanwhile, and tells about it', async () => {
    place(claude(), '1.1.0', true)
    writeFileSync(join(copy(), 'SKILL.md'), 'mine')
    renameSync(copy(), join(claude(), `.${NAME}.old`))
    expect(await refreshed('1.2.0')).toEqual([[claude()]])
    expect(skillMd()).toBe('mine')
    expect(readdirSync(claude())).toEqual([NAME])
  }, 60000)

  it('clears what an interrupted refresh left next to a copy that is up to date', async () => {
    place(claude(), '1.2.0', false)
    mkdirSync(join(claude(), `.${NAME}.new`))
    writeFileSync(join(claude(), `.${NAME}.new`, '.incomplete'), '')
    await refreshed('1.2.0')
    expect(readdirSync(claude())).toEqual([NAME])
  }, 60000)

  it('does not follow a link', async () => {
    const elsewhere = join(home, 'elsewhere')
    place(elsewhere, '1.1.0', true)
    const before = tree(elsewhere)
    mkdirSync(claude(), { recursive: true })
    symlinkSync(copy(elsewhere), copy(), 'junction')
    expect(await refreshed('1.2.0')).toEqual([])
    expect(tree(elsewhere)).toEqual(before)
    expect(readdirSync(claude())).toEqual([NAME])
  }, 60000)

  it('tells once when two sessions start together', async () => {
    place(claude(), '1.1.0', true)
    writeFileSync(join(copy(), 'SKILL.md'), 'mine')
    place(agents(), '1.1.0', true)
    const both = await Promise.all([start('1.2.0'), start('1.2.0')])
    await until('both folders', () => manifest().toldFor === '1.2.0' && manifest(agents()).appVersion === '1.2.0')
    await new Promise((r) => setTimeout(r, 1000))
    expect(both.flatMap((b) => b.told)).toEqual([[claude()]])
    expect(both.flatMap((b) => b.logs)).toEqual([])
    expect(skillMd()).toBe('mine')
    expect([readdirSync(claude()), readdirSync(agents())]).toEqual([[NAME], [NAME]])
  }, 60000)

  it('tells again at the next start when the app did not get the message', () => {
    place(claude(), '1.1.0', true)
    writeFileSync(join(copy(), 'SKILL.md'), 'mine')
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -LiteralPath (Join-Path $env:PC_BRIDGE PwshCommander.Bridge.dll)',
      "$refresh = [PwshCommander.Bridge.Engine].Assembly.GetType('PwshCommander.Bridge.AgentSkill').GetMethod('Refresh', [Reflection.BindingFlags]'NonPublic, Static')",
      '[void]$refresh.Invoke($null, @([Action[Exception]]{ param($e) throw $e }, [Func[string, bool]]{ param($folder) [Console]::Out.Write($folder); $false }))',
    ].join('\n')
    const env = { ...process.env, PWSHCMD_TEST_HOME: home, PWSHCMD_VERSION: '1.2.0', PC_BRIDGE: bridgeDir }
    const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { env, encoding: 'utf8' })
    expect(out).toBe(claude())
    expect(manifest().toldFor).toBeUndefined()
  }, 60000)

  it('goes on with the other folder when one fails, and says so in the log', async () => {
    place(claude(), '1.1.0', true)
    // Something of the user's is where the new copy would be prepared.
    mkdirSync(join(claude(), `.${NAME}.new`))
    writeFileSync(join(claude(), `.${NAME}.new`, 'notes.txt'), 'mine')
    place(agents(), '1.1.0', true)
    const { told, logs } = await start('1.2.0')
    await until('the log', () => logs.length > 0)
    expect(logs[0]).toMatchObject({ area: 'skill', level: 'warn', errorType: 'IOException' })
    await until('the other folder', () => manifest(agents()).appVersion === '1.2.0')
    expect(manifest().digest).toBe('old')
    expect(readFileSync(join(claude(), `.${NAME}.new`, 'notes.txt'), 'utf8')).toBe('mine')
    expect(told).toEqual([])
  }, 60000)

  it.each(['0.0.0-dev', undefined])('does nothing in a development build (%s)', async (version) => {
    place(claude(), '1.1.0', true)
    const before = tree(copy())
    const { s } = await start(version)
    await waitFor(s, 'prompt', 30000)
    await new Promise((r) => setTimeout(r, 1000))
    expect(tree(copy())).toEqual(before)
  }, 60000)
})
