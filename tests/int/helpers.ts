// Shared by the integration tests (pnpm test:int): paths, waiting for bridge events, test fixtures.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync } from 'node:fs'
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
 * Builds the PcMem test provider and content store (tests/fixtures/PcMem, against the bridge project) and copies
 * PcMem.dll to <dir>. The build output stays in the fixture's bin folder, so later runs are incremental.
 */
export function buildMemStore(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const project = resolve(testsDir, 'fixtures/PcMem/PcMem.csproj')
  execFileSync('dotnet', ['build', project, '-c', 'Release', '--nologo', '-v', 'q'], { stdio: 'pipe' })
  const out = join(dir, 'PcMem.dll')
  cpSync(resolve(testsDir, 'fixtures/PcMem/bin/Release/net8.0-windows/PcMem.dll'), out)
  return out
}
