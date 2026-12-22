// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { bridgeDir, testsDir, waitFor } from './helpers'
import * as ps from '../../src/renderer/src/lib/ps'
import type { BridgeEvent } from '../../src/shared/protocol'

// #88: virtual files (classic Outlook's attachments) dropped on a panel. The app hands the source's data object,
// marshaled for another process, to the session (`dropShare`), where the drop is the folder Drop:\<id>; the copy
// itself is a typed Copy-PcItem/Move-PcItem. The source here is a pwsh of its own (fixtures/DropSource.cs).
describe('virtual file drops', () => {
  let s: PwshSession
  let root: string
  let id = 0
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const dropPaths = (drop: { id: number; names: string[] }): string => ps.pathsArg([], drop.names.map((n) => `Drop:\\${drop.id}\\${n}`), false, Infinity)

  /** Starts a fake drag source with items; returns its objref and a way to read which contents it served. */
  async function source(items: { name: string; text?: string; medium?: string }[]): Promise<{ objref: string; calls: () => Promise<string[]>; end: () => void }> {
    const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(testsDir, 'fixtures', 'dropSource.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] })
    let buf = ''
    const waiters: ((line: string) => void)[] = []
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        waiters.shift()?.(line)
      }
    })
    const next = (): Promise<string> => new Promise((res) => waiters.push(res))
    const first = next()
    child.stdin.write(JSON.stringify(items) + '\n')
    const line = await first
    expect(line.startsWith('OBJREF ')).toBe(true)
    return {
      objref: line.slice(7),
      calls: async () => {
        const answer = next()
        child.stdin.write('calls\n')
        return JSON.parse(await answer) as string[]
      },
      end: () => {
        child.stdin.end()
        child.kill()
      },
    }
  }

  async function share(objref: string): Promise<{ id: number; names: string[] }> {
    const drop = ++id
    const r = (await s.request('dropShare', { drop, objref })) as { names: string[] }
    return { id: drop, names: r.names }
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-drops-')))
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
    const hello = waitFor(s, 'hello', 30000)
    await s.start()
    await hello
  }, 120000)

  afterAll(() => {
    s?.dispose()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // pwsh may still hold its location here while it exits
    }
  })

  it('copies attachments out of Drop:\\ with Copy-PcItem', async () => {
    const src = await source([
      { name: 'Re: Invoice.txt', text: 'invoice' },
      { name: 'docs' },
      { name: 'docs\\b.txt', text: 'beta', medium: 'hglobal' },
      { name: 'mail.msg', text: 'storage', medium: 'storage' },
    ])
    try {
      const drop = await share(src.objref)
      expect(drop.names).toEqual(['Re_ Invoice.txt', 'docs', 'mail.msg'])
      const dest = join(root, 'out')
      mkdirSync(dest)
      const r = await typed(ps.copyCmd(dropPaths(drop), dest, false))
      expect(r?.success).toBe(true)
      expect(readFileSync(join(dest, 'Re_ Invoice.txt'), 'utf8')).toBe('invoice')
      expect(readFileSync(join(dest, 'docs', 'b.txt'), 'utf8')).toBe('beta')
      expect(statSync(join(dest, 'mail.msg')).size).toBeGreaterThan(0)
      expect(readFileSync(join(dest, 'Re_ Invoice.txt:Zone.Identifier'), 'utf8')).toContain('ZoneId=3')
      expect((await src.calls()).sort()).toEqual(['0:stream', '2:hglobal', '3:storage'])
      await s.request('dropRelease', { drop: drop.id })
    } finally {
      src.end()
    }
  }, 60000)

  it('moves with Move-PcItem: the moved items leave Drop:\\', async () => {
    const src = await source([{ name: 'a.txt', text: 'alpha' }, { name: 'b.txt', text: 'beta' }])
    try {
      const drop = await share(src.objref)
      const dest = join(root, 'moved')
      mkdirSync(dest)
      const r = await typed(ps.moveCmd(dropPaths(drop), dest, false))
      expect(r?.success).toBe(true)
      expect(readFileSync(join(dest, 'a.txt'), 'utf8')).toBe('alpha')
      expect(readFileSync(join(dest, 'b.txt'), 'utf8')).toBe('beta')
      const left = join(root, 'left.txt')
      await s.request('run', { kind: 'silent', script: `@(Get-ChildItem ${q(`Drop:\\${drop.id}`)}).Count | Set-Content -LiteralPath ${q(left)}` })
      expect(readFileSync(left, 'utf8').trim()).toBe('0')
      await s.request('dropRelease', { drop: drop.id })
    } finally {
      src.end()
    }
  }, 60000)

  it('asks before overwriting, like any copy', async () => {
    const src = await source([{ name: 'x.txt', text: 'new' }])
    try {
      const drop = await share(src.objref)
      const dest = join(root, 'over')
      mkdirSync(dest)
      writeFileSync(join(dest, 'x.txt'), 'old')
      const asked: string[] = []
      const on = (e: BridgeEvent): void => {
        if (e.t !== 'overwrite') return
        asked.push(e.target)
        void s.request('overwrite', { ask: e.ask, answer: 'skip' })
      }
      s.on('event', on)
      await typed(ps.copyCmd(dropPaths(drop), dest, false)).finally(() => s.off('event', on))
      expect(asked).toHaveLength(1)
      expect(readFileSync(join(dest, 'x.txt'), 'utf8')).toBe('old')
      await s.request('dropRelease', { drop: drop.id })
    } finally {
      src.end()
    }
  }, 60000)
})
