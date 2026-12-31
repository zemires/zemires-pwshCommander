// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { bridgeDir, buildMemStore, waitFor } from './helpers'
import type { BridgeEvent, Listing, OverwriteAnswer, ProgressBar } from '../../src/shared/protocol'

// Content stores (API 1.2): Copy-PcItem/Move-PcItem between disk and a provider that registered an IPcContentStore
// (the PcMem fixture, drive Mem:), and within one store.
describe('content stores', () => {
  let s: PwshSession
  let root: string
  let n = 0
  const mem = '[PcMemTest.PcMemStore]'
  const p = (...parts: string[]): string => join(root, 'disk', ...parts)
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  /** Writes files (relative path → content) below the disk folder. */
  const files = (tree: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(tree)) {
      mkdirSync(dirname(p(rel)), { recursive: true })
      writeFileSync(p(rel), content)
    }
  }

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }
  const memText = (path: string): Promise<string> => evaluate(`${mem}::Text(${q(path)})`)

  /** Answers each overwrite question with answer; returns the questions. */
  async function answering<T>(answer: OverwriteAnswer, run: () => Promise<T>): Promise<{ result: T; asked: Extract<BridgeEvent, { t: 'overwrite' }>[] }> {
    const asked: Extract<BridgeEvent, { t: 'overwrite' }>[] = []
    const on = (e: BridgeEvent): void => {
      if (e.t !== 'overwrite') return
      asked.push(e)
      void s.request('overwrite', { ask: e.ask, answer })
    }
    s.on('event', on)
    try {
      return { result: await run(), asked }
    } finally {
      s.off('event', on)
    }
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-stores-')))
    const user = join(root, 'user')
    const plugin = join(user, 'Mem')
    mkdirSync(plugin, { recursive: true })
    buildMemStore(plugin)
    writeFileSync(join(plugin, 'plugin.psd1'), "@{\r\n  Name = 'Mem'\r\n  Version = '1.0.0'\r\n  ApiVersion = '1.2'\r\n  EntryScript = 'entry.ps1'\r\n  Modules = @('PcMem.dll')\r\n}\r\n")
    writeFileSync(join(plugin, 'entry.ps1'), '')
    mkdirSync(join(root, 'shipped'))
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: join(root, 'shipped'), pluginsPath: user })
    const hello = waitFor(s, 'hello', 30000)
    const plugins = waitFor(s, 'plugins', 30000)
    await s.start()
    await hello
    await plugins
  }, 120000)

  afterAll(() => {
    s?.dispose()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // the fixture dll stays loaded in pwsh until it exits
    }
  })

  it('copies a folder tree from disk into a store', async () => {
    files({ 'tree/a.txt': 'alpha', 'tree/sub/b.txt': 'beta' })
    await evaluate(`${mem}::Folder('in'); ${mem}::WriteDelayMs = 400`)
    const bars: ProgressBar[] = []
    const on = (e: BridgeEvent): void => void (e.t === 'progress' && bars.push(...e.bars))
    s.on('event', on)
    const r = await typed(`Copy-PcItem -LiteralPath ${q(p('tree'))} -Destination Mem:\\in`).finally(() => s.off('event', on))
    await evaluate(`${mem}::WriteDelayMs = 0`)
    expect(r?.success).toBe(true)
    expect(await memText('in\\tree\\a.txt')).toBe('alpha')
    expect(await memText('in\\tree\\sub\\b.txt')).toBe('beta')
    expect(bars.some((b) => b.activity === 'Copying')).toBe(true)
  }, 30000)

  it('copies the whole of a file that grew after planning', async () => {
    files({ 'grow/a.txt': 'first', 'grow/b.txt': 'short' })
    await evaluate(`${mem}::Folder('gr'); ${mem}::WriteDelayMs = 400`)
    let grown = false
    // The first progress comes as a.txt is copied (slowly): the walk is done, b.txt's planned size is 5.
    const on = (e: BridgeEvent): void => {
      if (grown || e.t !== 'progress' || !e.bars.some((b) => b.activity === 'Copying')) return
      grown = true
      appendFileSync(p('grow', 'b.txt'), ' and longer')
    }
    s.on('event', on)
    const r = await typed(`Copy-PcItem -LiteralPath ${q(p('grow'))} -Destination Mem:\\gr`).finally(() => s.off('event', on))
    await evaluate(`${mem}::WriteDelayMs = 0`)
    expect(r?.success).toBe(true)
    expect(grown).toBe(true)
    expect(await memText('gr\\grow\\b.txt')).toBe('short and longer')
    expect(await evaluate(`${mem}::Length('gr\\grow\\b.txt')`)).toBe('16')
  }, 30000)

  it('a failed overwrite on disk keeps the old file, and a failed new file leaves nothing', async () => {
    files({ 'brk/broken.bin': 'original' })
    await evaluate(`${mem}::Put('brk\\broken.bin', 'replacement')`)
    const msg = await evaluate(
      `Copy-PcItem -LiteralPath Mem:\\brk\\broken.bin -Destination ${q(p('brk'))} -Force -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message`,
    )
    expect(msg).toContain('Mem read failed midway')
    expect(readFileSync(p('brk', 'broken.bin'), 'utf8')).toBe('original')
    expect(readdirSync(p('brk'))).toEqual(['broken.bin'])
    mkdirSync(p('brk2'), { recursive: true })
    await evaluate(`Copy-PcItem -LiteralPath Mem:\\brk\\broken.bin -Destination ${q(p('brk2'))} -ErrorAction SilentlyContinue`)
    expect(readdirSync(p('brk2'))).toEqual([])
  }, 20000)

  it('copies from a store to disk and sets the time', async () => {
    await evaluate(`${mem}::Put('out\\t.txt', 'timed', [datetime]::new(2021, 2, 3, 4, 5, 6, [DateTimeKind]::Utc))`)
    mkdirSync(p('out'), { recursive: true })
    const r = await typed(`Copy-PcItem -LiteralPath Mem:\\out\\t.txt -Destination ${q(p('out'))}`)
    expect(r?.success).toBe(true)
    expect(readFileSync(p('out', 't.txt'), 'utf8')).toBe('timed')
    expect(statSync(p('out', 't.txt')).mtime.toISOString()).toBe('2021-02-03T04:05:06.000Z')
    // A file from a store gets the Internet zone's Mark of the Web, without the source's URL.
    expect(readFileSync(p('out', 't.txt') + ':Zone.Identifier', 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n')
  }, 20000)

  it('asks before overwriting a store file', async () => {
    files({ 'ow/a.txt': 'newer' })
    await evaluate(`${mem}::Put('ow\\a.txt', 'old')`)
    const cmd = `Copy-PcItem -LiteralPath ${q(p('ow', 'a.txt'))} -Destination Mem:\\ow`
    const skipped = await answering('skip', () => typed(cmd))
    expect(skipped.result?.success).toBe(true)
    expect(skipped.asked.map((e) => [e.target, e.src.size, e.dst.size])).toEqual([['Mem:\\ow\\a.txt', 5, 3]])
    expect(await memText('ow\\a.txt')).toBe('old')
    const forced = await answering('cancel', () => typed(`${cmd} -Force`))
    expect(forced.asked).toEqual([])
    expect(await memText('ow\\a.txt')).toBe('newer')
  }, 20000)

  it('moves from disk into a store and removes only what was copied', async () => {
    files({ 'm/src/a.txt': 'new', 'm/src/b.txt': 'new', 'm/src/sub/c.txt': 'new' })
    await evaluate(`${mem}::Put('mv\\src\\a.txt', 'old')`)
    const { result, asked } = await answering('skip', () => typed(`Move-PcItem -LiteralPath ${q(p('m', 'src'))} -Destination Mem:\\mv`))
    expect(result?.success).toBe(true)
    expect(asked.map((e) => e.target)).toEqual(['Mem:\\mv\\src\\a.txt'])
    expect(await memText('mv\\src\\a.txt')).toBe('old')
    expect(await memText('mv\\src\\b.txt')).toBe('new')
    expect(await memText('mv\\src\\sub\\c.txt')).toBe('new')
    expect(existsSync(p('m', 'src', 'a.txt'))).toBe(true)
    expect(existsSync(p('m', 'src', 'b.txt'))).toBe(false)
    expect(existsSync(p('m', 'src', 'sub'))).toBe(false)
  }, 20000)

  it('moves from a store to disk', async () => {
    await evaluate(`${mem}::Put('gone\\x.txt', 'x')`)
    const r = await typed(`Move-PcItem -LiteralPath Mem:\\gone -Destination ${q(p('back'))}`)
    expect(r?.success).toBe(true)
    expect(readFileSync(p('back', 'x.txt'), 'utf8')).toBe('x')
    expect(await evaluate(`${mem}::Exists('gone')`)).toBe('False')
  }, 20000)

  it('copies within one store with TryCopyWithin', async () => {
    const before = Number(await evaluate(`${mem}::CopiesWithin`))
    const r = await typed('Copy-PcItem -LiteralPath Mem:\\docs -Destination Mem:\\copy')
    expect(r?.success).toBe(true)
    expect(Number(await evaluate(`${mem}::CopiesWithin`))).toBe(before + 1)
    expect(await evaluate(`${mem}::Exists('copy\\a.txt')`)).toBe('True')
  }, 20000)

  it('moves within one store with TryMoveWithin: whole when the target is free, else file by file', async () => {
    const copies = await evaluate(`${mem}::CopiesWithin`)
    await evaluate(`${mem}::Put('w1\\f\\a.txt', 'a'); ${mem}::Put('w1\\f\\sub\\b.txt', 'b'); ${mem}::Folder('w2'); ${mem}::MovesWithin = 0`)
    try {
      expect((await typed('Move-PcItem -LiteralPath Mem:\\w1\\f -Destination Mem:\\w2'))?.success).toBe(true)
      expect(await evaluate(`${mem}::MovesWithin`)).toBe('1')
      expect(await memText('w2\\f\\sub\\b.txt')).toBe('b')
      expect(await evaluate(`${mem}::Exists('w1\\f')`)).toBe('False')
      // Merged into the folder that is there: a skipped file stays behind, with its folder.
      await evaluate(`${mem}::Put('w1\\f\\a.txt', 'new'); ${mem}::Put('w1\\f\\c.txt', 'c'); ${mem}::Put('w1\\f\\sub\\d.txt', 'd')`)
      const { result, asked } = await answering('skip', () => typed('Move-PcItem -LiteralPath Mem:\\w1\\f -Destination Mem:\\w2'))
      expect(result?.success).toBe(true)
      expect(asked.map((e) => e.target)).toEqual(['Mem:\\w2\\f\\a.txt'])
      expect(await evaluate(`${mem}::MovesWithin`)).toBe('3')
      expect(await memText('w2\\f\\a.txt')).toBe('a')
      expect(await memText('w2\\f\\c.txt')).toBe('c')
      expect(await memText('w2\\f\\sub\\d.txt')).toBe('d')
      expect(await memText('w1\\f\\a.txt')).toBe('new')
      expect(await evaluate(`${mem}::Exists('w1\\f\\c.txt'), ${mem}::Exists('w1\\f\\sub') -join ','`)).toBe('False,False')
      expect(await evaluate(`${mem}::CopiesWithin`)).toBe(copies)
    } finally {
      await evaluate(`${mem}::MovesWithin = -1`)
    }
  }, 30000)

  it('refuses a store folder into itself', async () => {
    const msg = await evaluate("Copy-PcItem -LiteralPath Mem:\\docs -Destination Mem:\\docs\\inner -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(msg).toContain('Cannot copy a folder into itself')
  }, 20000)

  it('refuses a case-only move within a case-insensitive store instead of losing the item', async () => {
    const folder = await evaluate("Move-PcItem -LiteralPath Mem:\\docs -Destination Mem:\\DOCS -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(folder).toContain('Cannot move a folder into itself')
    expect(await evaluate(`${mem}::Exists('docs\\a.txt')`)).toBe('True')
    expect(await evaluate(`${mem}::Exists('docs\\docs')`)).toBe('False')
    const file = await evaluate("Move-PcItem -LiteralPath Mem:\\hello.txt -Destination Mem:\\HELLO.txt -Force -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(file).toContain('Source and destination are the same')
    expect(await memText('hello.txt')).toBe('Hi')
  }, 20000)

  it('still refuses providers without a store', async () => {
    const msg = await evaluate("Copy-PcItem -LiteralPath Env:\\PATH -Destination Mem:\\ -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(msg).toContain('works on files and folders')
  }, 20000)

  it('lists a store folder with content: true', async () => {
    await evaluate(`${mem}::Put('in\\a.txt', 'abc')`)
    const l = (await s.request('list', { path: 'Mem:\\in' })) as Listing
    expect(l.provider).toBe('PcMem')
    expect(l.content).toBe(true)
    expect(l.items.map((i) => i.n)).toContain('a.txt')
    const disk = (await s.request('list', { path: root })) as Listing
    expect(disk.content).toBeFalsy()
  }, 20000)

  it('a failing store listing is an error', async () => {
    await expect(s.request('list', { path: 'Mem:\\fail' })).rejects.toThrow('Mem listing failed: boom')
  }, 20000)

  it('drives include store drives', async () => {
    const drives = (await s.request('drives', {})) as { name: string; provider: string; icon?: string | null }[]
    expect(drives.find((d) => d.name === 'Mem')?.provider).toBe('PcMem')
  }, 20000)

  it('reads the head of a store file', async () => {
    await evaluate(`${mem}::Put('rd\\f.txt', 'hello store')`)
    const r = (await s.request('read', { path: 'Mem:\\rd\\f.txt', max: 1000 })) as { path: string; text: string; truncated: boolean; size: number }
    expect(r.text).toBe('hello store')
    expect(r.truncated).toBe(false)
    expect(r.path).toBe('Mem:\\rd\\f.txt')
    const cut = (await s.request('read', { path: 'Mem:\\rd\\f.txt', max: 5 })) as { text: string; truncated: boolean }
    expect(cut.text).toBe('hello')
    expect(cut.truncated).toBe(true)
  }, 20000)

  it('media of a store file is a downloaded local copy, cached by size', async () => {
    await evaluate(`${mem}::Put('md\\pic.png', 'png bytes')`)
    const a = (await s.request('media', { path: 'Mem:\\md\\pic.png', decode: false })).path
    expect(a).toMatch(/pwshCommander\\view\\[0-9A-F]{16}\\pic\.png$/)
    expect(readFileSync(a, 'utf8')).toBe('png bytes')
    expect((await s.request('media', { path: 'Mem:\\md\\pic.png', decode: false })).path).toBe(a)
    await evaluate(`${mem}::Put('md\\pic.png', 'other png bytes')`)
    const b = (await s.request('media', { path: 'Mem:\\md\\pic.png', decode: false })).path
    expect(b).not.toBe(a)
    expect(readFileSync(b, 'utf8')).toBe('other png bytes')
    await expect(s.request('media', { path: 'Mem:\\md', decode: false })).rejects.toThrow(/Not a file/)
  }, 20000)

  it('dirSize of a store folder equals the store’s FolderSize', async () => {
    await evaluate(`${mem}::Put('sz\\a.txt', '12345'); ${mem}::Put('sz\\sub\\b.txt', '123')`)
    const r = (await s.request('dirSize', { path: 'Mem:\\sz' })) as { size: number }
    expect(r.size).toBe(8)
  }, 20000)

  it('Start-PcJob Copy from a store to disk', async () => {
    await evaluate(`${mem}::Put('jb\\j.txt', 'job bytes')`)
    mkdirSync(p('jobout'), { recursive: true })
    const done = new Promise<{ state: string; errors: number }>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('job timeout')), 25000)
      const on = (e: BridgeEvent): void => {
        const j = e.t === 'jobs' ? e.jobs.find((x) => x.name.startsWith('Copy j.txt') && !['Running', 'NotStarted'].includes(x.state)) : undefined
        if (!j) return
        clearTimeout(timer)
        s.off('event', on)
        res(j)
      }
      s.on('event', on)
    })
    const r = await typed(`Start-PcJob Copy Mem:\\jb\\j.txt ${q(p('jobout'))}`)
    expect(r?.success).toBe(true)
    const j = await done
    expect(j.state).toBe('Completed')
    expect(j.errors).toBe(0)
    expect(readFileSync(p('jobout', 'j.txt'), 'utf8')).toBe('job bytes')
  }, 40000)
})
