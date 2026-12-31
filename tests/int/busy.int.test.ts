// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Actions that wait for a running command (#381): they keep the selection and the folder they were started with.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { BridgeEvent, RunKind, SelectionPair } from '../../src/shared/protocol'
import { q } from '../../src/renderer/src/lib/ps'
import { dir, s, useBridgeSession } from './bridgeSession'
import { waitFor } from './helpers'

useBridgeSession()

const kinds: RunKind[] = ['typed', 'silent']
const out = (): string => join(dir, 'out.txt')
const sub = (): string => join(dir, 'sub')
const read = (): string => readFileSync(out(), 'utf8').trim()
const write = (expr: string): string => `${expr} | Set-Content -LiteralPath ${q(out())}`

/** The selection of a panel in the session's folder. */
const snap = (name: string): SelectionPair => ({
  active: { dir, provider: 'FileSystem', selected: [join(dir, name)], cursor: null },
  other: { dir: sub(), provider: 'FileSystem', selected: [], cursor: null },
})

/** A command that holds the terminal: returns once it runs. */
async function hold(): Promise<void> {
  const busy = waitFor(s, 'busy')
  void s.request('run', { kind: 'typed', script: 'Start-Sleep -Seconds 2' })
  await busy
}

beforeEach(async () => {
  await s.request('cd', { path: dir })
  rmSync(out(), { force: true })
})

describe('an action that waits', () => {
  it.each(kinds)('uses the selection it was started with (%s)', async (kind) => {
    await hold()
    const run = s.request('run', { kind, script: write('$selPaths'), sel: snap('a.txt') })
    const later = snap("it's.txt")
    s.setSelection(later.active, later.other)
    await run
    expect(read()).toBe(join(dir, 'a.txt'))
    // The command ended: the live selection again.
    await s.request('run', { kind, script: write('$selPaths') })
    expect(read()).toBe(join(dir, "it's.txt"))
  }, 30000)

  it('keeps the folder change it waits behind', async () => {
    await hold()
    void s.request('cd', { path: sub() })
    const run = s.request('run', { kind: 'typed', script: write('(Get-Location).Path') })
    void s.request('cd', { path: dir })
    await run
    expect(read()).toBe(sub())
  }, 30000)
})

describe('the busy event', () => {
  it.each([
    ['Start-Sleep -Milliseconds 300', 'Start-Sleep -Milliseconds 300'],
    ['$x = 1\n$x + 1', '$x = 1'],
    [`$null = '${'y'.repeat(300)}'`, `$null = '${'y'.repeat(191)}`],
  ])('names the command by its first line', async (script, command) => {
    const busy = waitFor(s, 'busy')
    await s.request('run', { kind: 'typed', script })
    expect((await busy).command).toBe(command)
  }, 30000)
})

describe('a request with a folder', () => {
  it.each(kinds)('runs there without a loc event (%s)', async (kind) => {
    const locs: string[] = []
    const on = (e: BridgeEvent): void => {
      if (e.t === 'loc') locs.push(e.path)
    }
    s.on('event', on)
    await s.request('run', { kind, script: write('(Get-Location).Path'), dir: sub() })
    s.off('event', on)
    expect(read()).toBe(sub())
    expect(locs).toEqual([])
    // Going back is reported as usual.
    const loc = waitFor(s, 'loc')
    await s.request('cd', { path: dir })
    expect((await loc).path).toBe(dir)
  }, 30000)

  it('leaves cd - alone when the shell is already there', async () => {
    const at = async (): Promise<string> => {
      await s.request('run', { kind: 'silent', script: write('$PWD.Path') })
      return read()
    }
    await s.request('run', { kind: 'silent', script: `Set-Location -LiteralPath ${q(dir)}` })
    const before = await at()
    await s.request('run', { kind: 'silent', script: `Set-Location -LiteralPath ${q(join(dir, 'sub'))}` })
    await s.request('run', { kind: 'silent', script: '$null = 1', dir: await at() })
    await s.request('run', { kind: 'silent', script: 'Set-Location -' })
    expect(await at()).toBe(before)
  }, 30000)

  it.each(kinds)('runs nothing when the folder is gone (%s)', async (kind) => {
    writeFileSync(out(), 'untouched')
    await expect(s.request('run', { kind, script: write("'ran'"), dir: join(dir, 'gone') })).rejects.toThrow(/gone/)
    expect(read()).toBe('untouched')
    expect((await s.request('run', { kind: 'typed', script: write("'next'") }, 10000))?.success).toBe(true)
    expect(existsSync(out()) && read()).toBe('next')
  }, 30000)
})
