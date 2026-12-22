// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The session most bridge tests run in: one per test file (useBridgeSession), started in a temporary folder
// <tmp>\pwshcmd-* holding a.txt, it's.txt and sub\. Its state is exported as live bindings.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import type { BridgeEvent, PcKeysDef, PsColors } from '../../src/shared/protocol'
import { PwshSession } from '../session'
import { bridgeDir, waitFor } from './helpers'

export let s: PwshSession
export let dir: string
/** Everything the terminal printed since the start (or since resetOut). */
export let out = ''
export let startupKeys: PcKeysDef | null = null
export let startupColors: PsColors | null = null
export let mainPid = 0
export let startHello: Extract<BridgeEvent, { t: 'hello' }>

export function resetOut(): void {
  out = ''
}

/** Starts the file's session before its tests and disposes it after them. */
export function useBridgeSession(): void {
  beforeAll(async () => {
    // Long names: on GitHub's runners %TEMP% is a short (8.3) path, C:\Users\RUNNER~1\…, while pwsh reports
    // locations with long names.
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-')))
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.txt'), 'hello')
    writeFileSync(join(dir, "it's.txt"), 'quote')
    // Invoke-PcAdmin starts its helper without a UAC prompt (not elevated), so the whole path is testable.
    process.env.PWSHCMD_ADMIN_NOELEVATE = '1'
    s = new PwshSession({ bridgeDir, cwd: dir, cols: 120, rows: 30, shippedPluginsPath: join(dir, 'no-shipped-plugins') })
    s.on('data', (d: string) => (out += d))
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'keys' && !startupKeys) startupKeys = e.def
      if (e.t === 'colors' && !startupColors) startupColors = e.colors
    })
    const hello = waitFor(s, 'hello', 30000)
    await s.start()
    startHello = await hello.catch((e: Error) => {
      throw new Error(`${e.message}\n--- terminal output ---\n${out}`)
    })
    mainPid = startHello.pid
    await waitFor(s, 'prompt', 30000).catch(() => undefined)
  }, 60000)

  afterAll(() => s?.dispose())
}
