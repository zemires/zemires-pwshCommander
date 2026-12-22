// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { startFakeAzure, SUBSCRIPTION, TENANT, TEST_TOKEN } from '../fixtures/fakeAzure'
import { bridgeDir, waitFor, withClipboard } from './helpers'
import type { BridgeEvent, DriveInfo, Listing, OverwriteAnswer } from '../../src/shared/protocol'

// The shipped Azure plugin (resources/plugins/Azure, built by pnpm bridge) against the loopback fake of ARM and the
// Blob service (fixtures/fakeAzure.ts), with the test token.
describe('azure', () => {
  let s: PwshSession
  let fake: Awaited<ReturnType<typeof startFakeAzure>>
  let root: string
  let n = 0
  const acct = 'Az:\\contoso.com\\Sub A\\acct'
  const c1 = `${acct}\\c1`
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const names = (l: Listing): [string, boolean][] => l.items.map((i): [string, boolean] => [i.n, i.d]).sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1))

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-azure-')))
    fake = await startFakeAzure()
    fake.state.put('acct', 'c1', 'dir/x.txt', 'x')
    fake.state.put('acct', 'c1', 'f.txt', 'hello')
    fake.state.put('acct', 'c1', 'a[1].txt', 'w')
    // Containers exist before the first listing: a listing under 5 s old answers whether a path exists.
    fake.state.put('acct', 'same', 'a', 'blob')
    fake.state.put('acct', 'same', 'a/x', 'below')
    for (let i = 1; i <= 5; i++) fake.state.put('acct', 'many', `b${i}.txt`, String(i))
    for (const c of ['up', 'job', 'ow', 'mv', 'del', 'f7', 'empty', 'ren', 'rd', 'size', 'odd', 'pm', 'skip']) fake.state.container('acct', c)
    fake.state.container('hns', 'h1')
    const saved = { arm: process.env.PWSHCMD_AZURE_ARM_URL, token: process.env.PWSHCMD_AZURE_TEST_TOKEN }
    process.env.PWSHCMD_AZURE_ARM_URL = `${fake.url}/arm/`
    process.env.PWSHCMD_AZURE_TEST_TOKEN = TEST_TOKEN
    try {
      s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
      const hello = waitFor(s, 'hello', 30000)
      const plugins = waitFor(s, 'plugins', 30000)
      await s.start()
      await hello
      await plugins
    } finally {
      for (const [k, v] of [['PWSHCMD_AZURE_ARM_URL', saved.arm], ['PWSHCMD_AZURE_TEST_TOKEN', saved.token]] as const)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
  }, 120000)

  afterAll(async () => {
    s?.dispose()
    await fake?.close()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // pwsh may still hold its folder
    }
  })

  it('lists every level', async () => {
    const top = await s.request('list', { path: 'Az:\\' })
    expect(top).toMatchObject({ provider: 'Azure', path: 'Az:\\', parent: null })
    expect(names(top)).toEqual([['contoso.com', true]])
    expect(names(await s.request('list', { path: 'Az:\\contoso.com' }))).toEqual([['Sub A', true]])
    expect(names(await s.request('list', { path: 'Az:\\contoso.com\\Sub A' }))).toEqual([
      ['acct', true],
      ['hns', true],
    ])
    expect(names(await s.request('list', { path: acct })).filter(([n]) => ['c1', 'many', 'same'].includes(n))).toEqual([
      ['c1', true],
      ['many', true],
      ['same', true],
    ])
    expect((await s.request('list', { path: 'Az:\\contoso.com' })).parent).toBe('Az:\\')
    // Tenant and subscription by id, with forward slashes.
    const byId = `Az://${TENANT.tenantId}/${SUBSCRIPTION.subscriptionId}/acct`
    expect(names(await s.request('list', { path: byId })).filter(([n]) => n === 'c1')).toEqual([['c1', true]])
    const l = await s.request('list', { path: c1 })
    expect(l).toMatchObject({ provider: 'Azure', path: c1, parent: acct })
    expect(names(l)).toEqual([
      ['a[1].txt', false],
      ['dir', true],
      ['f.txt', false],
    ])
    const f = l.items.find((i) => i.n === 'f.txt')!
    expect(f.s).toBe(5)
    expect(Math.abs(f.m - Date.now())).toBeLessThan(10 * 60_000)
  }, 30000)

  it('cd and gci in the terminal', async () => {
    expect((await typed(`cd ${q(c1)}`))?.success).toBe(true)
    try {
      expect(await evaluate('(Get-Location).Path')).toBe(c1)
      expect(await evaluate("(gci).Name -join ','")).toBe('dir,a[1].txt,f.txt')
      expect(await evaluate("(gci dir).Name -join ','")).toBe('x.txt')
      expect(await evaluate("(gci -LiteralPath f.txt).Length")).toBe('5')
    } finally {
      await typed(`cd ${q(root)}`)
    }
  }, 30000)

  it('lists and gets an item with wildcard characters', async () => {
    expect((await s.request('list', { path: c1 })).items.some((i) => i.n === 'a[1].txt' && !i.d)).toBe(true)
    expect(await evaluate(`(Get-Item -LiteralPath ${q(`${c1}\\a[1].txt`)}).Name`)).toBe('a[1].txt')
    expect(await evaluate(`Test-Path -LiteralPath ${q(`${c1}\\a[1].txt`)}`)).toBe('True')
    expect(await evaluate(`Test-Path -LiteralPath ${q(`${c1}\\nope.txt`)}`)).toBe('False')
  }, 30000)

  it('shows a blob and a folder of the same name', async () => {
    expect(names(await s.request('list', { path: `${acct}\\same` }))).toEqual([
      ['a', false],
      ['a', true],
    ])
    expect(names(await s.request('list', { path: `${acct}\\same\\a` }))).toEqual([['x', false]])
  }, 30000)

  it('pages large folders', async () => {
    fake.state.maxResults = 2
    try {
      const before = fake.state.requests.length
      const l = await s.request('list', { path: `${acct}\\many` })
      expect(l.items.map((i) => i.n).sort()).toEqual(['b1.txt', 'b2.txt', 'b3.txt', 'b4.txt', 'b5.txt'])
      expect(fake.state.requests.slice(before).filter((r) => r.url.includes('/many?') && r.url.includes('marker=')).length).toBeGreaterThanOrEqual(2)
    } finally {
      fake.state.maxResults = 5000
    }
  }, 30000)

  it('explains a missing data role', async () => {
    fake.state.failNext(403, 'AuthorizationPermissionMismatch')
    await expect(s.request('list', { path: c1 })).rejects.toThrow(/Storage Blob Data Reader/)
    // The next listing works again.
    expect((await s.request('list', { path: c1 })).items.length).toBeGreaterThan(0)
  }, 30000)

  it('gets a new token after a 401 and lists', async () => {
    const before = fake.state.requests.length
    fake.state.unauthorizedOnce()
    expect(names(await s.request('list', { path: `${acct}\\many` })).length).toBe(5)
    // The refused request (the first after unauthorizedOnce) was sent again.
    const [refused, retried] = fake.state.requests.slice(before, before + 2)
    expect(retried).toEqual(refused)
  }, 30000)

  it('shows the format view of Azure items', async () => {
    const l = await s.request('list', { path: c1, format: true })
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind', 'Length', 'LastWriteTime', 'Location', 'Sku', 'AccessTier', 'ContentType'])
    const f = l.items.findIndex((i) => i.n === 'f.txt')
    expect(l.items[f].f?.slice(0, 3)).toEqual(['f.txt', 'Blob', '5'])
  }, 30000)

  it('the Azure drive is in the drive list', async () => {
    const drives = (await s.request('drives', {})) as DriveInfo[]
    expect(drives.find((d) => d.name === 'Az')).toMatchObject({ provider: 'Azure', path: 'Az:\\', description: 'Azure Blob Storage' })
  }, 30000)

  // ---- changes through the content store (Copy-PcItem/Move-PcItem, jobs, the provider's item cmdlets)

  const disk = (...parts: string[]): string => join(root, 'disk', ...parts)
  /** Writes files (relative path → content) below the disk folder; a path ending in / is an empty folder. */
  const files = (tree: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(tree)) {
      if (rel.endsWith('/')) {
        mkdirSync(disk(rel), { recursive: true })
        continue
      }
      mkdirSync(dirname(disk(rel)), { recursive: true })
      writeFileSync(disk(rel), content)
    }
  }
  const blob = (container: string, name: string, account = 'acct'): string | undefined =>
    fake.state.accounts.get(account)?.get(container)?.get(name)?.data.toString('utf8')
  const blobNames = (container: string, account = 'acct'): string[] => [...(fake.state.accounts.get(account)?.get(container)?.keys() ?? [])].sort()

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

  it('copies a folder from disk into a container and back', async () => {
    files({ 'tree/a.txt': 'alpha', 'tree/sub/b.txt': 'beta' })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('tree'))} -Destination ${q(`${acct}\\up`)}`))?.success).toBe(true)
    expect(blob('up', 'tree/a.txt')).toBe('alpha')
    expect(blob('up', 'tree/sub/b.txt')).toBe('beta')
    expect(fake.state.accounts.get('acct')!.get('up')!.get('tree/a.txt')!.contentType).toBe('text/plain')
    mkdirSync(disk('back'), { recursive: true })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${acct}\\up\\tree`)} -Destination ${q(disk('back'))}`))?.success).toBe(true)
    expect(readFileSync(disk('back', 'tree', 'a.txt'), 'utf8')).toBe('alpha')
    expect(readFileSync(disk('back', 'tree', 'sub', 'b.txt'), 'utf8')).toBe('beta')
  }, 30000)

  it('copies as a job', async () => {
    files({ 'jobs/j.txt': 'job bytes' })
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
    expect((await typed(`Start-PcJob Copy ${q(disk('jobs', 'j.txt'))} ${q(`${acct}\\job`)}`))?.success).toBe(true)
    const j = await done
    expect(j).toMatchObject({ state: 'Completed', errors: 0 })
    expect(blob('job', 'j.txt')).toBe('job bytes')
  }, 40000)

  it('asks before overwriting a blob', async () => {
    files({ 'ow/a.txt': 'newer' })
    fake.state.put('acct', 'ow', 'a.txt', 'old')
    const cmd = `Copy-PcItem -LiteralPath ${q(disk('ow', 'a.txt'))} -Destination ${q(`${acct}\\ow`)}`
    const skipped = await answering('skip', () => typed(cmd))
    expect(skipped.result?.success).toBe(true)
    expect(skipped.asked.map((e) => [e.target, e.src.size, e.dst.size])).toEqual([[`${acct}\\ow\\a.txt`, 5, 3]])
    expect(blob('ow', 'a.txt')).toBe('old')
    const forced = await answering('cancel', () => typed(`${cmd} -Force`))
    expect(forced.asked).toEqual([])
    expect(blob('ow', 'a.txt')).toBe('newer')
  }, 30000)

  it('moves a file from disk into Azure', async () => {
    files({ 'mv/m.txt': 'moved' })
    expect((await typed(`Move-PcItem -LiteralPath ${q(disk('mv', 'm.txt'))} -Destination ${q(`${acct}\\mv`)}`))?.success).toBe(true)
    expect(blob('mv', 'm.txt')).toBe('moved')
    expect(existsSync(disk('mv', 'm.txt'))).toBe(false)
  }, 30000)

  it('deletes a folder', async () => {
    fake.state.put('acct', 'del', 'd/a.txt', 'a')
    fake.state.put('acct', 'del', 'd/e/b.txt', 'b')
    fake.state.put('acct', 'del', 'keep.txt', 'k')
    expect((await typed(`Remove-Item -LiteralPath ${q(`${acct}\\del\\d`)} -Recurse -Force`))?.success).toBe(true)
    expect(blobNames('del')).toEqual(['keep.txt'])
    expect(names(await s.request('list', { path: `${acct}\\del` }))).toEqual([['keep.txt', false]])
  }, 30000)

  it('F7 makes a virtual folder that a copy then fills', async () => {
    expect((await typed(`New-Item -ItemType Directory -Path ${q(`${acct}\\f7\\v`)} | Out-Null`))?.success).toBe(true)
    expect(blobNames('f7')).toEqual([])
    expect(names(await s.request('list', { path: `${acct}\\f7` }))).toEqual([['v', true]])
    files({ 'f7/x.txt': 'filled' })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('f7', 'x.txt'))} -Destination ${q(`${acct}\\f7\\v`)}`))?.success).toBe(true)
    expect(blob('f7', 'v/x.txt')).toBe('filled')
    expect(names(await s.request('list', { path: `${acct}\\f7\\v` }))).toEqual([['x.txt', false]])
  }, 30000)

  it('F7 on an HNS account makes a directory', async () => {
    const h1 = 'Az:\\contoso.com\\Sub A\\hns\\h1'
    expect((await typed(`New-Item -ItemType Directory -Path ${q(`${h1}\\dir`)} | Out-Null`))?.success).toBe(true)
    const marker = fake.state.accounts.get('hns')!.get('h1')!.get('dir')!
    expect(marker.data.length).toBe(0)
    expect(marker.metadata.hdi_isfolder).toBe('true')
    expect(names(await s.request('list', { path: h1 }))).toEqual([['dir', true]])
  }, 30000)

  it('empty folder copied into a flat account warns', async () => {
    files({ 'e/full/x.txt': 'x', 'e/empty/': '' })
    const warned = await evaluate(`Copy-PcItem -LiteralPath ${q(disk('e'))} -Destination ${q(`${acct}\\empty`)} -WarningVariable w 3>$null; $w -join '|'`)
    expect(warned).toBe(`empty folders are not kept by Blob Storage: ${acct}\\empty\\e\\empty`)
    expect(blobNames('empty')).toEqual(['e/full/x.txt'])
    // A move leaves the folder that was not kept on disk.
    files({ 'm2/full/y.txt': 'y', 'm2/empty/': '' })
    await evaluate(`Move-PcItem -LiteralPath ${q(disk('m2'))} -Destination ${q(`${acct}\\empty`)} 3>$null`)
    expect(blob('empty', 'm2/full/y.txt')).toBe('y')
    expect(existsSync(disk('m2', 'full', 'y.txt'))).toBe(false)
    expect(existsSync(disk('m2', 'empty'))).toBe(true)
  }, 30000)

  it('a partial move out of Azure keeps a blob named like a folder', async () => {
    // Blob a/sub next to folder a/sub/: the walk copies the folder; the blob cannot land on disk (a folder is there).
    fake.state.put('acct', 'pm', 'a/sub', 'blob of the folder’s name')
    fake.state.put('acct', 'pm', 'a/sub/x.txt', 'x')
    fake.state.put('acct', 'pm', 'a/y.txt', 'remote')
    files({ 'pmout/a/y.txt': 'local' })
    await answering('skip', () => evaluate(`Move-PcItem -LiteralPath ${q(`${acct}\\pm\\a`)} -Destination ${q(disk('pmout'))} -ErrorAction SilentlyContinue`))
    expect(readFileSync(disk('pmout', 'a', 'sub', 'x.txt'), 'utf8')).toBe('x')
    expect(blobNames('pm')).toEqual(['a/sub', 'a/y.txt'])
    expect(blob('pm', 'a/sub')).toBe('blob of the folder’s name')
  }, 30000)

  it('a move out of Azure refuses a folder with names it cannot address and deletes nothing', async () => {
    // "f//x" has an empty segment: no Az: path reaches it, so the walk cannot copy it.
    fake.state.put('acct', 'skip', 'f//x', 'unreachable')
    fake.state.put('acct', 'skip', 'f/a.txt', 'a')
    mkdirSync(disk('skipout'), { recursive: true })
    const msg = await evaluate(
      `Move-PcItem -LiteralPath ${q(`${acct}\\skip\\f`)} -Destination ${q(disk('skipout'))} -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message`,
    )
    expect(msg).toContain('cannot address and cannot be copied')
    expect(msg).not.toContain('http')
    expect(blobNames('skip')).toEqual(['f//x', 'f/a.txt'])
  }, 30000)

  it('renames a blob', async () => {
    fake.state.put('acct', 'ren', 'old.txt', 'r')
    fake.state.put('acct', 'ren', 'd/x.txt', 'x')
    const before = fake.state.requests.length
    expect((await typed(`Rename-Item -LiteralPath ${q(`${acct}\\ren\\old.txt`)} -NewName new.txt`))?.success).toBe(true)
    expect((await typed(`Rename-Item -LiteralPath ${q(`${acct}\\ren\\d`)} -NewName e`))?.success).toBe(true)
    expect(blobNames('ren')).toEqual(['e/x.txt', 'new.txt'])
    expect(blob('ren', 'new.txt')).toBe('r')
    // Copied by Azure (Put Blob From URL), not through this machine.
    expect(fake.state.requests.slice(before).filter((r) => r.method === 'GET' && r.url.includes('/ren/'))).toEqual([])
  }, 30000)

  it('reads the head of a blob (F3)', async () => {
    fake.state.put('acct', 'rd', 'f.txt', 'hello azure\nline 2')
    const r = (await s.request('read', { path: `${acct}\\rd\\f.txt`, max: 1000 })) as { text: string; truncated: boolean; size: number }
    expect(r).toMatchObject({ text: 'hello azure\nline 2', truncated: false, size: 18 })
    expect(await evaluate(`(Get-Content -LiteralPath ${q(`${acct}\\rd\\f.txt`)}) -join '|'`)).toBe('hello azure|line 2')
  }, 30000)

  it('reads bytes of a blob at an offset for the hex view (#164)', async () => {
    const text = Array.from({ length: 20_000 }, (_, i) => String(i % 10).repeat(10)).join('')
    fake.state.put('acct', 'rd', 'big.txt', text)
    for (const offset of [150_000, 10]) {
      const r = await s.request('readRange', { path: `${acct}\\rd\\big.txt`, offset, length: 20 })
      expect(r).toMatchObject({ size: 200_000, offset })
      expect(Buffer.from(r.data, 'base64').toString()).toBe(text.slice(offset, offset + 20))
    }
    // Finding bytes in it (#165), forward and back.
    const pattern = Buffer.from('7777777777888').toString('base64')
    const path = `${acct}\\rd\\big.txt`
    expect(await s.request('findBytes', { path, patterns: [pattern], from: 0 })).toMatchObject({ size: 200_000, offset: 70 })
    expect((await s.request('findBytes', { path, patterns: [pattern], from: 200_000, back: true })).offset).toBe(199_970)
  }, 30000)

  it('folder size', async () => {
    fake.state.put('acct', 'size', 'a.txt', '12345')
    fake.state.put('acct', 'size', 'sub/b.txt', '123')
    expect(((await s.request('dirSize', { path: `${acct}\\size` })) as { size: number }).size).toBe(8)
  }, 30000)

  it('round-trips odd names', async () => {
    files({ 'odd/a b#%+.txt': 'odd', 'odd/ü.txt': 'umlaut' })
    const r = await typed(`Copy-PcItem -LiteralPath ${q(disk('odd', 'a b#%+.txt'))},${q(disk('odd', 'ü.txt'))} -Destination ${q(`${acct}\\odd`)}`)
    expect(r?.success).toBe(true)
    expect(blobNames('odd')).toEqual(['a b#%+.txt', 'ü.txt'])
    mkdirSync(disk('oddback'), { recursive: true })
    const back = await typed(`Copy-PcItem -LiteralPath ${q(`${acct}\\odd\\a b#%+.txt`)},${q(`${acct}\\odd\\ü.txt`)} -Destination ${q(disk('oddback'))}`)
    expect(back?.success).toBe(true)
    expect(readFileSync(disk('oddback', 'a b#%+.txt'), 'utf8')).toBe('odd')
    expect(readFileSync(disk('oddback', 'ü.txt'), 'utf8')).toBe('umlaut')
  }, 30000)

  it('Test-PcPlugin passes for Azure', async () => {
    const dir = join(bridgeDir, '..', 'plugins', 'Azure')
    const json = await evaluate(`Test-PcPlugin ${q(dir)} 3>$null | Select-Object Status, Providers, Commands, MenuItems, HotlistItems | ConvertTo-Json -Compress -Depth 3`)
    const raw = JSON.parse(json) as { Status: string; Providers: string[]; Commands: string[]; MenuItems: string[]; HotlistItems: string[] }
    const r = { Status: raw.Status, Providers: [raw.Providers].flat(), Commands: [raw.Commands].flat(), Menu: [raw.MenuItems].flat(), Hotlist: [raw.HotlistItems].flat() }
    expect(r.Status).toBe('ok')
    expect(r.Providers).toContain('Azure')
    expect(r.Commands).toContain('azure-signin')
    expect(r.Menu).toEqual(expect.arrayContaining(['Copy URL', 'Sign in to Azure…']))
    expect(r.Hotlist).toContain('Azure')
  }, 60000)

  it('Copy URL has no query', async () => {
    s.setSelection(
      { dir: c1, provider: 'Azure', selected: [`${c1}\\f.txt`], cursor: `${c1}\\f.txt` },
      { dir: root, provider: 'FileSystem', selected: [], cursor: null },
    )
    try {
      const script = await evaluate("($__pcKeys.menu | Where-Object { $_.title -eq 'Copy URL' -and @($_.scope.provider) -contains 'Azure' }).script")
      await withClipboard(async () => {
        expect((await typed(`& { ${script} }`))?.success).toBe(true)
        expect(await evaluate('Get-Clipboard -Raw')).toBe(`${fake.url}/blob/acct/c1/f.txt`)
      })
    } finally {
      s.setSelection(
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
      )
    }
  }, 30000)

  it('no sign-in shows the sign-in message', async () => {
    const saved = { arm: process.env.PWSHCMD_AZURE_ARM_URL, token: process.env.PWSHCMD_AZURE_TEST_TOKEN }
    process.env.PWSHCMD_AZURE_ARM_URL = `${fake.url}/arm/`
    delete process.env.PWSHCMD_AZURE_TEST_TOKEN
    const s2 = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
    try {
      const hello = waitFor(s2, 'hello', 30000)
      const plugins = waitFor(s2, 'plugins', 30000)
      await s2.start()
      await hello
      await plugins
      await expect(s2.request('list', { path: 'Az:\\' })).rejects.toThrow(
        'Azure sign-in for home has expired or is missing: run Connect-AzAccount -Tenant home (or az login --tenant home), then Ctrl+R.',
      )
    } finally {
      s2.dispose()
      for (const [k, v] of [['PWSHCMD_AZURE_ARM_URL', saved.arm], ['PWSHCMD_AZURE_TEST_TOKEN', saved.token]] as const)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
  }, 120000)
})
