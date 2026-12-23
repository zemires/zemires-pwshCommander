// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the administrator helper's own log (AdminLog in Admin.cs): types and codes, no messages, 30 days, nothing at level off.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { bridgeDir } from './helpers'

const SECRET = 'C:\\Users\\jane\\hunter2.txt'

describe("the administrator helper's log", () => {
  let temp: string
  beforeAll(() => {
    temp = mkdtempSync(join(tmpdir(), 'pwshcmd-adminlog-'))
  })
  afterAll(() => rmSync(temp, { recursive: true, force: true }))

  /** Calls AdminLog.Write in a pwsh of its own whose TEMP is ours. */
  function write(level: string): string[] {
    const script = [
      `$a = [Reflection.Assembly]::LoadFrom(${q(join(bridgeDir, 'PwshCommander.Bridge.dll'))})`,
      `$t = $a.GetTypes() | Where-Object Name -eq AdminLog`,
      `$ex = [IO.IOException]::new(${q(SECRET)}, [UnauthorizedAccessException]::new(${q(SECRET)}))`,
      `$t.GetMethod('Write').Invoke($null, @($ex))`,
    ].join('\n')
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, TEMP: temp, TMP: temp, PWSHCMD_LOG: level } })
    return readdirSync(join(temp, 'pwshCommander'))
  }

  it('writes types and codes to a dated file and deletes old ones', () => {
    const dir = join(temp, 'pwshCommander')
    mkdirSync(dir)
    writeFileSync(join(dir, 'admin-helper-2020-01-01.log'), 'old')
    writeFileSync(join(dir, 'admin-helper-notes.log'), 'not ours')

    expect(write('off')).toEqual(['admin-helper-notes.log'])

    const files = write('')
    expect(existsSync(join(dir, 'admin-helper-notes.log'))).toBe(true)
    const log = files.find((f) => /^admin-helper-\d{4}-\d\d-\d\d\.log$/.test(f))!
    const text = readFileSync(join(dir, log), 'utf8')
    expect(text).not.toMatch(/jane|hunter2/)
    expect(JSON.parse(text)).toMatchObject({
      level: 'error',
      event: 'admin_helper_failed',
      errors: ['IOException 0x80131620', 'UnauthorizedAccessException 0x80070005'],
    })
  }, 60000)
})
