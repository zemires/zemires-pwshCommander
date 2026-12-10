// Integration test: real pwsh.exe under ConPTY + the built bridge. Run with `pnpm test:int`
// (needs `pnpm bridge` first). Exercises the risky part of the design: running UI requests
// on the main runspace while PSReadLine waits at the prompt.
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from './session'
import type { BridgeEvent } from '../shared/protocol'

const bridgeDir = resolve(__dirname, '../../resources/bridge')

function waitFor<T extends BridgeEvent['t']>(s: PwshSession, t: T, timeout = 15000): Promise<Extract<BridgeEvent, { t: T }>> {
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

describe('PwshSession + bridge', () => {
  let s: PwshSession
  let dir: string
  let out = ''

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pwshcmd-'))
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.txt'), 'hello')
    writeFileSync(join(dir, "it's.txt"), 'quote')
    s = new PwshSession({ bridgeDir, cwd: dir, cols: 120, rows: 30 })
    s.on('data', (d: string) => (out += d))
    const hello = waitFor(s, 'hello', 30000)
    await s.start()
    await hello.catch((e: Error) => {
      throw new Error(`${e.message}\n--- terminal output ---\n${out}`)
    })
    await waitFor(s, 'prompt', 30000).catch(() => undefined)
  }, 60000)

  afterAll(() => s?.dispose())

  it('lists a directory through Get-ChildItem in the background lane', async () => {
    const l = await s.request('list', { path: dir })
    expect(l.provider).toBe('FileSystem')
    expect(l.path).toBe(dir)
    expect(l.parent).toBe(dirname(dir))
    const names = l.items.map((i) => i.n).sort()
    expect(names).toEqual(['a.txt', "it's.txt", 'sub'])
    expect(l.items.find((i) => i.n === 'sub')?.d).toBe(true)
    expect(l.items.find((i) => i.n === 'a.txt')?.s).toBe(5)
  })

  it('lists other providers', async () => {
    const l = await s.request('list', { path: 'HKCU:\\Software' })
    expect(l.provider).toBe('Registry')
    expect(l.items.length).toBeGreaterThan(0)
  })

  it('runs a silent cd on the main runspace while at the prompt', async () => {
    const sub = join(dir, 'sub')
    const loc = waitFor(s, 'loc')
    await s.request('cd', { path: sub })
    expect((await loc).path).toBe(sub)
  }, 20000)

  it('runs a typed command as if the user typed it, with selection variables', async () => {
    const target = join(dir, 'out.txt')
    s.setSelection(
      { dir, provider: 'FileSystem', selected: [join(dir, 'a.txt'), join(dir, "it's.txt")], cursor: join(dir, 'a.txt') },
      { dir: join(dir, 'sub'), provider: 'FileSystem', selected: [], cursor: null },
    )
    const r = await s.request('run', {
      kind: 'typed',
      script: `($sel.Name -join ';') + '|' + $target | Set-Content -LiteralPath '${target}'`,
    })
    expect(r?.success).toBe(true)
    expect(readFileSync(target, 'utf8').trim()).toBe(`a.txt;it's.txt|${join(dir, 'sub')}`)
    expect(out).toContain('Set-Content') // echoed in the terminal like a typed command
  }, 20000)

  it('copies via the generated command and reports failure status', async () => {
    const ok = await s.request('run', { kind: 'typed', script: `Copy-Item -LiteralPath $selPaths -Destination $target` })
    expect(ok?.success).toBe(true)
    expect(existsSync(join(dir, 'sub', 'a.txt'))).toBe(true)
    const bad = await s.request('run', { kind: 'typed', script: `Get-Item -LiteralPath '${join(dir, 'nope')}'` })
    expect(bad?.success).toBe(false)
  }, 20000)

  it('extracts shell icons as PNG data URLs', async () => {
    const r = await s.request('icons', {
      items: [
        { key: 'dir', path: 'folder', kind: 'dir' },
        { key: '.txt', path: join(dir, 'a.txt'), kind: 'ext' },
        { key: 'pwsh', path: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe', kind: 'path' },
      ],
    })
    for (const k of ['dir', '.txt', 'pwsh']) expect(r[k]).toMatch(/^data:image\/png;base64,.{100,}/)
    expect(r.dir).not.toBe(r['.txt'])
  })

  it('reads a file head for the viewer', async () => {
    const h = await s.request('read', { path: join(dir, 'a.txt') })
    expect(h.text).toBe('hello')
    expect(h.binary).toBe(false)
  })
})
