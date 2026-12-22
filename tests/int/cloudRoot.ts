// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Real cloud folders (Windows Cloud Files API) for tests, as OneDrive's: every folder in one is a reparse point.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll } from 'vitest'
import { testsDir } from './helpers'

/**
 * Returns a function that makes `path` a cloud folder holding `items` (folders end in \, parents first; files are
 * online-only, and no provider runs, so reading one fails). They become ordinary folders again after the tests.
 */
export function useCloudRoots(): (path: string, items: string[]) => string {
  const roots: string[] = []
  const run = (...args: string[]): void =>
    void execFileSync('pwsh', ['-NoProfile', '-File', resolve(testsDir, 'fixtures/cloud-root.ps1'), ...args], { stdio: 'pipe' })
  afterAll(() => {
    for (const r of roots) run(r, '-Unregister')
  }, 60000)
  return (path, items) => {
    mkdirSync(path, { recursive: true })
    run(path, '-Items', items.join(';'))
    roots.push(path)
    return path
  }
}
