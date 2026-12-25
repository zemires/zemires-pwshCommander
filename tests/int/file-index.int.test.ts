// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The index cmdlets of Go to file (FileIndexCmdlets.cs). The app holds the index; here the test answers for it.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BridgeEvent, FileIndexInfo } from '../../src/shared/protocol'
import { dir, s, useBridgeSession } from './bridgeSession'

useBridgeSession()

type Ask = Extract<BridgeEvent, { t: 'indexAsk' }>
const info = (patch: Partial<FileIndexInfo> = {}): FileIndexInfo => ({ root: 'D:\\r', kind: 'git', files: 1234, busy: false, text: true, unused: 60, ...patch })

let asked: Ask[] = []
let answer: (e: Ask) => { index?: FileIndexInfo | null; error?: string } | null = () => ({ index: null })
const listen = (e: BridgeEvent): void => {
  if (e.t !== 'indexAsk') return
  asked.push(e)
  const a = answer(e)
  if (a) void s.request('index', { ask: e.ask, ...a })
}

/** Runs a line as typed; what it wrote (as JSON) and whether it succeeded. */
async function typed(script: string, reply: typeof answer): Promise<{ ok: boolean; asked: [string, string | null][]; out: unknown }> {
  asked = []
  answer = reply
  s.off('event', listen).on('event', listen)
  const file = join(dir, 'index-out.json')
  const r = await s.request('run', { kind: 'typed', script: `$o = $null; $o = ${script}` })
  const ok = r?.success !== false
  await s.request('run', { kind: 'silent', script: `ConvertTo-Json -Compress -InputObject $o | Set-Content -LiteralPath '${file}'` })
  return { ok, asked: asked.map((e) => [e.op, e.path]), out: JSON.parse(readFileSync(file, 'utf8')) }
}
afterEach(() => void s.off('event', listen))

describe('index cmdlets', () => {
  it('shows the open index, and nothing when none is open', async () => {
    const r = await typed('Get-PcFileIndex', () => ({ index: info() }))
    expect(r.asked).toEqual([['get', null]])
    expect(r.out).toMatchObject({ Root: 'D:\\r', Kind: 'git', Files: 1234, State: 'Ready', TextSearch: 'Ready' })
    expect(new Date((r.out as { LastUsed: string }).LastUsed).getTime()).toBeLessThan(Date.now() - 50_000)
    expect((await typed('Get-PcFileIndex', () => ({ index: info({ kind: 'cloud', text: false }) }))).out).toMatchObject({ TextSearch: 'None' })
    expect((await typed('Get-PcFileIndex', () => ({ index: null }))).out).toBeNull()
  })

  it("opens the active panel's folder, or the one given", async () => {
    const quiet = await typed('Start-PcFileIndex .\\sub', () => ({ index: info() }))
    expect(quiet).toMatchObject({ ok: true, asked: [['start', join(dir, 'sub')]], out: null })
    const passed = await typed("Start-PcFileIndex -Path 'sub' -PassThru", () => ({ index: info() }))
    expect(passed.out).toMatchObject({ Root: 'D:\\r' })
    const registry = await typed('Start-PcFileIndex HKCU:\\Software', () => ({ index: info() }))
    expect(registry).toMatchObject({ ok: false, asked: [] })
  })

  it('waits until names and text are ready', async () => {
    let n = 0
    const r = await typed('Start-PcFileIndex . -Wait -PassThru', () => ({ index: info(n++ < 1 ? { busy: true } : n < 4 ? { text: false } : {}) }))
    expect(r.asked.map((a) => a[0])).toEqual(['start', 'get', 'get', 'get'])
    expect(r.out).toMatchObject({ State: 'Ready', TextSearch: 'Ready' })
  })

  it('stops waiting when the index is closed', async () => {
    const r = await typed('Start-PcFileIndex . -Wait', (e) => ({ index: e.op === 'start' ? info({ busy: true }) : null }))
    expect(r.ok).toBe(false)
  })

  it('reads again, closes and forgets', async () => {
    expect((await typed('Update-PcFileIndex', () => ({ index: info() }))).asked).toEqual([['update', null]])
    expect((await typed('Stop-PcFileIndex', () => ({ index: null }))).asked).toEqual([['stop', null]])
    expect((await typed('Clear-PcFileHistory', () => ({ index: null }))).asked).toEqual([['clear', null]])
  })

  it("fails with the app's reason", async () => {
    expect((await typed('Update-PcFileIndex', () => ({ error: 'No index is open.' }))).ok).toBe(false)
  })

  it('ends with Ctrl+C while the app does not answer', async () => {
    asked = []
    answer = () => {
      setTimeout(() => s.write('\x03'), 300)
      return null
    }
    s.on('event', listen)
    await s.request('run', { kind: 'typed', script: 'Get-PcFileIndex' }, 15_000)
    expect(asked).toHaveLength(1)
    // A late answer is no error.
    await expect(s.request('index', { ask: asked[0].ask, index: null })).resolves.toBeDefined()
  })
})
