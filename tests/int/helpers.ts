// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Shared by the integration tests (pnpm test:int): paths, waiting for bridge events, test fixtures.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { BridgeEvent } from '../../src/shared/protocol'
import type { PwshSession } from '../session'

/** The tests folder: fixtures and paths into the repository resolve from here. */
export const testsDir = resolve(__dirname, '..')
export const bridgeDir = resolve(testsDir, '../resources/bridge')
export const hasGit = ((): boolean => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

export function waitFor<T extends BridgeEvent['t']>(s: PwshSession, t: T, timeout = 15000): Promise<Extract<BridgeEvent, { t: T }>> {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`timeout waiting for ${t}`)), timeout)
    const on = (e: BridgeEvent): void => {
      if (e.t === t) {
        clearTimeout(timer)
        s.off('event', on)
        res(e as Extract<BridgeEvent, { t: T }>)
      }
    }
    s.on('event', on)
  })
}

/**
 * Builds the PcMem test provider and content store (tests/fixtures/PcMem, against the bridge project). Run once,
 * by globalSetup.ts, before the test files start: files run in parallel, and two builds into the fixture's bin
 * folder at once would collide. The build output stays there, so later runs are incremental.
 */
export function buildMemStoreProject(): void {
  const project = resolve(testsDir, 'fixtures/PcMem/PcMem.csproj')
  execFileSync('dotnet', ['build', project, '-c', 'Release', '--nologo', '-v', 'q'], { stdio: 'pipe' })
}

/** Copies PcMem.dll (built by globalSetup.ts, buildMemStoreProject) to <dir>. */
export function buildMemStore(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const out = join(dir, 'PcMem.dll')
  cpSync(resolve(testsDir, 'fixtures/PcMem/bin/Release/net8.0-windows/PcMem.dll'), out)
  return out
}

const clipboardLock = join(tmpdir(), 'pwshcmd-int-clipboard.lock')

/**
 * Runs fn holding the Windows clipboard, which every test file shares: files run in parallel (one worker process
 * each), so a test that writes the clipboard and reads it back takes this lock, a folder made atomically in %TEMP%.
 * A lock older than two minutes is left over from a killed run and is taken over.
 */
export async function withClipboard<T>(fn: () => Promise<T>): Promise<T> {
  for (const end = Date.now() + 60000; ; ) {
    try {
      mkdirSync(clipboardLock)
      break
    } catch {
      try {
        if (Date.now() - statSync(clipboardLock).mtimeMs > 120000) rmSync(clipboardLock, { recursive: true, force: true })
      } catch {
        // Released meanwhile.
      }
      if (Date.now() > end) throw new Error('timeout waiting for the clipboard lock')
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  try {
    return await fn()
  } finally {
    rmSync(clipboardLock, { recursive: true, force: true })
  }
}
