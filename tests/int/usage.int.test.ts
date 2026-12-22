// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): folder sizes, the disk usage view and .lnk shortcuts.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { dir, s, useBridgeSession } from './bridgeSession'
import type { BridgeEvent } from '../../src/shared/protocol'

describe('PwshSession + bridge', () => {
  useBridgeSession()

  it('calculates a folder size recursively, hidden files included', async () => {
    const root = join(dir, 'sized')
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    writeFileSync(join(root, 'one.bin'), Buffer.alloc(1000))
    writeFileSync(join(root, 'a', 'b', 'two.bin'), Buffer.alloc(234))
    writeFileSync(join(root, 'a', '.hidden'), Buffer.alloc(6))
    const r = await s.request('dirSize', { path: root })
    expect(r).toEqual({ size: 1240, files: 3, dirs: 2 })
    await expect(s.request('dirSize', { path: join(root, 'one.bin') })).rejects.toThrow(/Not a folder/)
  })

  describe('disk usage (#33)', () => {
    let root = ''
    let n = 0
    const KB = 1024
    /** Runs PowerShell silently in the session and returns what it wrote, trimmed. */
    const evaluate = async (expr: string): Promise<string> => {
      const file = join(dir, `usage-eval-${++n}.txt`)
      await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
      return readFileSync(file, 'utf8').trim()
    }
    type Usage = Extract<BridgeEvent, { t: 'usage' }>
    const waitUsage = (walk: number, pred: (e: Usage) => boolean, timeout = 20000): Promise<Usage> =>
      new Promise((res, rej) => {
        const timer = setTimeout(() => {
          s.off('event', on)
          rej(new Error('timeout waiting for a usage event'))
        }, timeout)
        const on = (e: BridgeEvent): void => {
          if (e.t === 'usage' && e.walk === walk && pred(e)) {
            clearTimeout(timer)
            s.off('event', on)
            res(e)
          }
        }
        s.on('event', on)
      })

    beforeAll(() => {
      // big\ 150 KB in 2 files, small\deep\ 1 KB, one.bin 10 KB, a junction to big\ (not followed), a sparse file.
      root = join(dir, 'usage')
      mkdirSync(join(root, 'big'), { recursive: true })
      mkdirSync(join(root, 'small', 'deep'), { recursive: true })
      writeFileSync(join(root, 'big', 'a.bin'), Buffer.alloc(100 * KB, 1))
      writeFileSync(join(root, 'big', 'b.bin'), Buffer.alloc(50 * KB, 1))
      writeFileSync(join(root, 'small', 'deep', 'x.bin'), Buffer.alloc(KB, 1))
      writeFileSync(join(root, 'one.bin'), Buffer.alloc(10 * KB, 1))
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', join(root, 'link'), join(root, 'big')], { stdio: 'ignore' })
      const sparse = join(root, 'sparse.bin')
      writeFileSync(sparse, '')
      execFileSync('fsutil', ['sparse', 'setflag', sparse], { stdio: 'ignore' })
      execFileSync('pwsh', ['-NoProfile', '-Command', `$f = [IO.File]::OpenWrite(${q(sparse)}); $f.SetLength(64MB); $f.Close()`])
    })

    it('Get-PcFolderUsage gives sizes on disk, largest first, without following junctions', async () => {
      type Item = { Name: string; IsFolder: boolean; Size: number; Length: number; Files: number; Folders: number; Percent: number }
      const items = JSON.parse(await evaluate(`ConvertTo-Json -Compress -InputObject @(Get-PcFolderUsage ${q(root)} | Select-Object Name, IsFolder, Size, Length, Files, Folders, Percent)`)) as Item[]
      const by = new Map(items.map((i) => [i.Name, i]))
      expect([...by.keys()].sort()).toEqual(['big', 'one.bin', 'small', 'sparse.bin'])
      expect(by.get('big')).toMatchObject({ IsFolder: true, Length: 150 * KB, Files: 2, Folders: 0 })
      expect(by.get('big')!.Size).toBeGreaterThanOrEqual(150 * KB)
      expect(by.get('small')).toMatchObject({ Length: KB, Files: 1, Folders: 1 })
      // Sparse: 64 MB long, next to nothing allocated.
      expect(by.get('sparse.bin')!.Length).toBe(64 * 1024 * KB)
      expect(by.get('sparse.bin')!.Size).toBeLessThan(KB * KB)
      expect(items[0].Name).toBe('big')
      for (let i = 1; i < items.length; i++) expect(items[i - 1].Size).toBeGreaterThanOrEqual(items[i].Size)
      const tree = JSON.parse(await evaluate(`Get-PcFolderUsage ${q(root)} -AsTree | ConvertTo-Json -Compress -Depth 6`)) as Item & { Children: (Item & { Children: Item[] })[] }
      expect(tree).toMatchObject({ Files: 5, Folders: 3, Length: 161 * KB + 64 * 1024 * KB })
      expect(tree.Children.find((c) => c.Name === 'small')!.Children.map((c) => c.Name)).toEqual(['deep'])
      const deep = JSON.parse(await evaluate(`ConvertTo-Json -Compress -InputObject @(Get-PcFolderUsage ${q(root)} -Depth 3 | Select-Object Name)`)) as { Name: string }[]
      expect(deep.map((d) => d.Name)).toContain('x.bin')
      expect(await evaluate(`try { Get-PcFolderUsage HKCU:\\Software } catch { $_.Exception.Message }`)).toMatch(/file-system folders only/)
    }, 30000)

    it('Space (dirSize) uses the same walk: lengths, no junctions', async () => {
      expect(await s.request('dirSize', { path: root })).toEqual({ size: 161 * KB + 64 * 1024 * KB, files: 5, dirs: 3 })
    })

    it('walks in the background, answers by level, syncs, walks again, stops and closes', async () => {
      const started = await s.request('usage', { action: 'start', path: root })
      const walk = started.walk
      await waitUsage(walk, (e) => e.done && !e.running)
      const top = await s.request('usage', { action: 'level', walk, path: root, files: true })
      expect(top.inside).toBe(true)
      expect(top.node).toMatchObject({ files: 5, folders: 3, done: true })
      expect(top.dirs!.map((d) => d.n).sort()).toEqual(['big', 'small'])
      expect(top.files!.map((f) => f.n).sort()).toEqual(['one.bin', 'sparse.bin'])
      const inner = await s.request('usage', { action: 'level', walk, path: join(root, 'small'), files: false })
      expect(inner.dirs).toEqual([expect.objectContaining({ n: 'deep', files: 1, length: KB, done: true })])
      expect((await s.request('usage', { action: 'level', walk, path: dir })).inside).toBe(false)

      // A folder gone and a new one: the listing's names drive the tree.
      rmSync(join(root, 'small'), { recursive: true })
      mkdirSync(join(root, 'fresh'))
      writeFileSync(join(root, 'fresh', 'f.bin'), Buffer.alloc(20 * KB, 1))
      const synced = waitUsage(walk, (e) => !e.running)
      expect((await s.request('usage', { action: 'sync', walk, path: root, names: ['big', 'fresh'] })).changed).toBe(true)
      await synced
      const after = await s.request('usage', { action: 'level', walk, path: root, files: true })
      expect(after.dirs!.map((d) => d.n).sort()).toEqual(['big', 'fresh'])
      expect(after.node).toMatchObject({ files: 5, folders: 2, length: 180 * KB + 64 * 1024 * KB })

      // Ctrl+R on a subfolder: walked again and swapped in.
      writeFileSync(join(root, 'big', 'c.bin'), Buffer.alloc(30 * KB, 1))
      const again = waitUsage(walk, (e) => !e.running)
      expect((await s.request('usage', { action: 'refresh', walk, path: join(root, 'big') })).started).toBe(true)
      await again
      const big = await s.request('usage', { action: 'level', walk, path: root })
      expect(big.dirs!.find((d) => d.n === 'big')).toMatchObject({ files: 3, length: 180 * KB })
      expect(big.node).toMatchObject({ files: 6, length: 210 * KB + 64 * 1024 * KB })

      await s.request('usage', { action: 'stop', walk })
      await s.request('usage', { action: 'close', walk })
      await expect(s.request('usage', { action: 'level', walk, path: root })).rejects.toThrow(/unknown walk/)
      await expect(s.request('usage', { action: 'start', path: join(root, 'one.bin') })).rejects.toThrow(/Not a folder/)
    }, 30000)
  })

  it('tells where a .lnk shortcut points (#134)', async () => {
    const root = join(dir, 'links')
    mkdirSync(join(root, 'target dir'), { recursive: true })
    writeFileSync(join(root, 'doc.txt'), 'x')
    mkdirSync(join(root, 'gone'))
    const make = (lnk: string, target: string): string =>
      `$l = (New-Object -ComObject WScript.Shell).CreateShortcut(${q(join(root, lnk))}); $l.TargetPath = ${q(target)}; $l.Save()`
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', [
      make('folder.lnk', join(root, 'target dir')),
      make('file.lnk', join(root, 'doc.txt')),
      make('gone.lnk', join(root, 'gone')),
    ].join('; ')], { stdio: 'pipe' })
    rmSync(join(root, 'gone'), { recursive: true })
    expect(await s.request('shortcut', { path: join(root, 'folder.lnk') })).toEqual({ target: join(root, 'target dir'), kind: 'folder' })
    expect(await s.request('shortcut', { path: join(root, 'file.lnk') })).toEqual({ target: join(root, 'doc.txt'), kind: 'file' })
    expect(await s.request('shortcut', { path: join(root, 'gone.lnk') })).toEqual({ target: join(root, 'gone'), kind: 'missing' })
    await expect(s.request('shortcut', { path: join(root, 'none.lnk') })).rejects.toThrow(/Cannot find/)
  }, 30000)
})
