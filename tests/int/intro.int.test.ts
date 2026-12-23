// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): Show-PcIntro in a real terminal: its pages, the keys it reads and what the answers
// do. The shipped OhMyPosh plugin is the real one; finding and starting Oh My Posh are replaced, so nothing is installed.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import type { BridgeEvent } from '../../src/shared/protocol'
import { PwshSession } from '../session'
import { bridgeDir, testsDir, waitFor } from './helpers'

describe('Show-PcIntro', () => {
  let root = ''
  let s: PwshSession
  let out = ''
  let themes: string[] = []
  const enabled = (): string => join(root, 'enabled.txt')

  // eslint-disable-next-line no-control-regex
  const text = (): string => out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  async function shows(part: string): Promise<void> {
    for (const end = Date.now() + 15000; !text().includes(part); ) {
      if (Date.now() > end) throw new Error(`the terminal never showed "${part}":\n${text()}`)
      await new Promise((r) => setTimeout(r, 30))
    }
  }
  const silent = (script: string): Promise<unknown> => s.request('run', { kind: 'silent', script })
  const intro = (): Promise<{ success?: boolean } | null> => s.request('run', { kind: 'typed', script: 'Show-PcIntro' })
  /** Waits for a page (its heading's "n/6" and its question), then presses a key. */
  async function answer(page: number, prompt: string, key: string): Promise<void> {
    await shows(`${page}/6`)
    const at = text().lastIndexOf(`${page}/6`)
    for (const end = Date.now() + 15000; !text().slice(at).includes(prompt); ) {
      if (Date.now() > end) throw new Error(`page ${page} never showed "${prompt}":\n${text()}`)
      await new Promise((r) => setTimeout(r, 30))
    }
    s.write(key)
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-intro-')))
    const shipped = join(root, 'shipped')
    mkdirSync(join(root, 'user'))
    cpSync(resolve(testsDir, '../resources/plugins/OhMyPosh'), join(shipped, 'OhMyPosh'), { recursive: true })
    // A key moved and one removed: the intro shows the keys as they are.
    writeFileSync(join(root, 'user', 'keys.ps1'), 'Remove-PcKey F7\r\nSet-PcKey F9 mkdir\r\nRemove-PcKey Alt+F7\r\n')
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 40, keysPath: join(root, 'user', 'keys.ps1'), shippedPluginsPath: shipped })
    s.on('data', (d: string) => (out += d))
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'theme') themes.push(e.theme)
    })
    const prompt = waitFor(s, 'prompt', 30000)
    await s.start()
    await prompt
    await silent(`function global:Find-OhMyPosh { 'omp.exe' }; function global:Test-OhMyPoshFont { $true }; function global:Enable-OhMyPosh { Set-Content -LiteralPath ${q(enabled())} 'on' }`)
  }, 60000)
  afterAll(() => s?.dispose())
  beforeEach(() => {
    out = ''
    themes = []
  })

  it('goes through every page; Enter changes nothing', async () => {
    const done = intro()
    for (const page of [1, 2, 3]) await answer(page, 'Enter: next', '\r')
    await answer(4, 'Which one?', '\r')
    await answer(5, 'Turn it on?', '\r')
    expect((await done)?.success).toBe(true)
    const t = text()
    for (const v of ['$sel holds', '$selPaths holds', '$target the other']) expect(t).toContain(v)
    expect(t).toMatch(/F9 +new folder/)
    expect(t).not.toMatch(/F7 +new folder/)
    expect(t).not.toContain('find files')
    expect(t).toContain('Oh My Posh prompt')
    expect(t).toContain('GitHub Copilot')
    expect(t).toContain('run Show-PcIntro')
    expect(themes).toEqual([])
    expect(existsSync(enabled())).toBe(false)
  }, 60000)

  it('sends the colour mode and turns Oh My Posh on', async () => {
    const done = intro()
    for (const page of [1, 2, 3]) await answer(page, 'Enter: next', ' ')
    // A key that is no answer is ignored.
    await answer(4, 'Which one?', 'xl')
    await answer(5, 'Turn it on?', 'y')
    expect((await done)?.success).toBe(true)
    expect(themes).toEqual(['light'])
    expect(readFileSync(enabled(), 'utf8').trim()).toBe('on')
  }, 60000)

  it('shows the install line before it asks, and goes on when that fails', async () => {
    // Never run: it only has to be found on PATH.
    writeFileSync(join(root, 'winget.cmd'), '@exit /b 1\r\n')
    await silent(`$env:PATH = ${q(root)} + ';' + $env:PATH; function global:Find-OhMyPosh { }; function global:Get-OhMyPoshCommand { "throw 'no network'" }`)
    const done = intro()
    for (const page of [1, 2, 3]) await answer(page, 'Enter: next', '\r')
    await answer(4, 'Which one?', 'd')
    await answer(5, 'Turn it on?', 'y')
    await done
    expect(text()).toContain('downloads and installs it with winget')
    expect(text()).toContain('Oh My Posh is not on: no network')
    expect(text()).toContain('6/6')
    expect(themes).toEqual(['dark'])
  }, 60000)

  it.each([
    ['Q', 'q'],
    ['Ctrl+C', '\x03'],
  ])('ends with %s, and the prompt works again', async (_name, key) => {
    const done = intro()
    await answer(1, 'Enter: next', key)
    await done
    expect(text()).not.toContain('2/6')
    expect((await s.request('run', { kind: 'typed', script: '$null = 1' }))?.success).toBe(true)
  }, 60000)
})
