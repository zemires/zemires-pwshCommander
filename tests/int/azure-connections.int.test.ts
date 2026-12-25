// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { SAS_SIG, startFakeAzure, TEST_KEY } from '../fixtures/fakeAzure'
import { bridgeDir, waitFor } from './helpers'
import type { Listing } from '../../src/shared/protocol'

// Saved connections and the local emulator on the Az: drive (#110, #305), without any Entra sign-in: two fakes stand
// in for Azurite on two ports. Connections go to the real Windows Credential Manager under a prefix of this run's own.
describe('azure connections', () => {
  let s: PwshSession
  let one: Awaited<ReturnType<typeof startFakeAzure>>
  let two: Awaited<ReturnType<typeof startFakeAzure>>
  let other: Server
  let root: string
  let output = ''
  let n = 0
  const prefix = `pwshCommander-test:${randomUUID()}:`
  const port = (url: string): string => new URL(url).port
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const names = (l: Listing): string[] => l.items.map((i) => i.n)

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String -Width 500 | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  /** What Get-Clipboard returns in this session: the user's own clipboard is neither read nor changed. */
  const clipboard = (text: string) => evaluate(`Set-Item function:global:Get-Clipboard { param([switch] $Raw) ${q(text)} }`)

  /** Saves a connection with the input from the clipboard, as a user would. */
  async function add(name: string, input: string, args = ''): Promise<void> {
    await clipboard(input)
    expect((await typed(`Add-AzureConnection ${q(name)} -FromClipboard ${args}`))?.success).toBe(true)
  }

  async function until(check: () => boolean): Promise<void> {
    await expect.poll(check, { timeout: 15000 }).toBe(true)
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-azconn-')))
    one = await startFakeAzure()
    two = await startFakeAzure()
    // Something else on a configured port is no emulator.
    other = createServer((_, res) => res.end('hello'))
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()))
    one.state.put('devstoreaccount1', 'c1', 'dir/a b.txt', 'local')
    two.state.put('devstoreaccount1', 'c2', 'two.txt', 'second')
    one.state.put('keyed', 'k1', 'k.txt', 'by key')
    one.state.put('shared', 's1', 'in/s.txt', 'by sas')
    one.state.put('public', 'p1', 'p.txt', 'open')
    const env: Record<string, string | undefined> = {
      PWSHCMD_AZURE_ARM_URL: `${one.url}/arm/`,
      PWSHCMD_AZURE_TEST_TOKEN: undefined,
      PWSHCMD_AZURE_TEST_EMULATOR_PORT: port(one.url),
      PWSHCMD_AZURE_EMULATOR_PORTS: `${port(two.url)},${(other.address() as AddressInfo).port}`,
      PWSHCMD_AZURE_CREDENTIAL_PREFIX: prefix,
    }
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
    const set = (values: Record<string, string | undefined>): void => {
      for (const [k, v] of Object.entries(values))
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
    set(env)
    try {
      s = new PwshSession({ bridgeDir, cwd: root, cols: 160, rows: 30 })
      s.on('data', (d: string) => (output += d))
      const hello = waitFor(s, 'hello', 30000)
      const plugins = waitFor(s, 'plugins', 30000)
      await s.start()
      await hello
      await plugins
    } finally {
      set(saved)
    }
  }, 120000)

  afterAll(async () => {
    try {
      await evaluate('Get-AzureConnection | ForEach-Object { Remove-AzureConnection $_.Name }; Remove-AzureConnection damaged -ErrorAction Ignore')
    } finally {
      s?.dispose()
      await one?.close()
      await two?.close()
      other?.close()
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {
        // pwsh may still hold its folder
      }
    }
  }, 60000)

  it('shows running emulators in the root without a sign-in, and nothing else that listens', async () => {
    expect(names(await s.request('list', { path: 'Az:\\' }))).toEqual(['#emulator', `#emulator-${port(two.url)}`])
    expect(names(await s.request('list', { path: 'Az:\\#emulator' }))).toEqual(['c1'])
    expect((await s.request('list', { path: 'Az:\\#emulator' })).parent).toBe('Az:\\')
    expect(names(await s.request('list', { path: 'Az:\\#emulator\\c1\\dir' }))).toEqual(['a b.txt'])
    expect(await evaluate("(gci 'Az:\\' -WarningVariable w 3>$null).Count; $w")).toMatch(/^2\s+Tenants are not shown\. Azure sign-in for home/)
  }, 30000)

  it('a tenant path still asks for the sign-in', async () => {
    await expect(s.request('list', { path: 'Az:\\contoso.com' })).rejects.toThrow(/run Connect-AzAccount/)
  }, 30000)

  it('works in the emulator: containers, copies in and out, view, delete', async () => {
    mkdirSync(join(root, 'disk'))
    writeFileSync(join(root, 'disk', 'ü #1.txt'), 'up')
    expect((await typed(`New-Item -ItemType Directory -Path 'Az:\\#emulator\\new' | Out-Null`))?.success).toBe(true)
    expect((await typed(`Copy-PcItem -LiteralPath ${q(join(root, 'disk', 'ü #1.txt'))} -Destination 'Az:\\#emulator\\new'`))?.success).toBe(true)
    expect(one.state.accounts.get('devstoreaccount1')!.get('new')!.get('ü #1.txt')!.data.toString()).toBe('up')
    expect(await s.request('read', { path: 'Az:\\#emulator\\new\\ü #1.txt', max: 100 })).toMatchObject({ text: 'up' })
    expect((await typed(`Copy-PcItem -LiteralPath 'Az:\\#emulator\\c1\\dir' -Destination ${q(join(root, 'disk'))}`))?.success).toBe(true)
    expect(readFileSync(join(root, 'disk', 'dir', 'a b.txt'), 'utf8')).toBe('local')
    expect((await typed(`Remove-Item -LiteralPath 'Az:\\#emulator\\new' -Recurse -Force`))?.success).toBe(true)
    expect(one.state.accounts.get('devstoreaccount1')!.has('new')).toBe(false)
  }, 60000)

  it('uploads more than one block, signed', async () => {
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(9 << 20, 7))
    expect((await typed(`Copy-PcItem -LiteralPath ${q(join(root, 'big.bin'))} -Destination 'Az:\\#emulator\\c1'`))?.success).toBe(true)
    expect(one.state.accounts.get('devstoreaccount1')!.get('c1')!.get('big.bin')!.data.length).toBe(9 << 20)
  }, 60000)

  it('copies between two emulators', async () => {
    const target = `Az:\\#emulator-${port(two.url)}\\c2`
    expect((await typed(`Copy-PcItem -LiteralPath 'Az:\\#emulator\\c1\\dir' -Destination ${q(target)}`))?.success).toBe(true)
    expect(two.state.accounts.get('devstoreaccount1')!.get('c2')!.get('dir/a b.txt')!.data.toString()).toBe('local')
    expect(names(await s.request('list', { path: target })).sort()).toEqual(['dir', 'two.txt'])
  }, 30000)

  it('says when an emulator does not run or a port is none', async () => {
    const gone = await startFakeAzure()
    await gone.close()
    await expect(s.request('list', { path: `Az:\\#emulator-${port(gone.url)}` })).rejects.toThrow(
      `The storage emulator does not answer on 127.0.0.1:${port(gone.url)}: start Azurite, then Ctrl+R.`,
    )
    expect(await evaluate("Test-Path -LiteralPath 'Az:\\#emulator-99999'")).toBe('False')
  }, 30000)

  it('saves connections with a key, a SAS and none, and lists them', async () => {
    await add('Keyed', `DefaultEndpointsProtocol=http;AccountName=keyed;AccountKey=${TEST_KEY};BlobEndpoint=${one.url}/keyed`)
    await add('partner', `${one.url}/shared/s1?sv=2024-11-04&sr=c&sp=rwdl&se=2040-01-01T00%3A00%3A00Z&sig=${SAS_SIG}`)
    await add('open', `${one.url}/public/p1`)
    expect(names(await s.request('list', { path: 'Az:\\' }))).toEqual(['#emulator', `#emulator-${port(two.url)}`, '#Keyed', '#open', '#partner'])
    expect(names(await s.request('list', { path: 'Az:\\#keyed\\k1' }))).toEqual(['k.txt'])
    // A connection to one container shows its folders at once.
    expect(names(await s.request('list', { path: 'Az:\\#partner' }))).toEqual(['in'])
    expect(await s.request('read', { path: 'Az:\\#partner\\in\\s.txt', max: 100 })).toMatchObject({ text: 'by sas' })
    expect(await s.request('read', { path: 'Az:\\#open\\p.txt', max: 100 })).toMatchObject({ text: 'open' })
    const shown = JSON.parse(await evaluate('Get-AzureConnection | Select-Object Name, Container, @{ n = "Access"; e = { "$($_.Access)" } } | ConvertTo-Json -Compress')) as unknown
    expect(shown).toEqual([
      { Name: 'Keyed', Container: null, Access: 'AccountKey' },
      { Name: 'open', Container: 'p1', Access: 'Anonymous' },
      { Name: 'partner', Container: 's1', Access: 'Sas' },
    ])
  }, 60000)

  it('F7 at the root asks for the input hidden', async () => {
    const secret = `${one.url}/shared/s1?sr=c&sp=rl&sig=${SAS_SIG}`
    const from = output.length
    const done = typed(`New-Item -ItemType Directory -Path 'Az:\\typed' | Out-Null`)
    await until(() => output.slice(from).includes('input is hidden'))
    s.write(secret + '\r')
    expect((await done)?.success).toBe(true)
    await until(() => output.slice(from).includes('shared/s1, access Sas'))
    expect(names(await s.request('list', { path: 'Az:\\#typed' }))).toEqual(['in'])
  }, 40000)

  it('a refused input is an error that does not repeat it', async () => {
    await clipboard('AccountName=x;AccountKey=TOPSECRET!')
    const message = await evaluate(`Add-AzureConnection bad -FromClipboard -ErrorVariable e 2>$null; $e | Out-String`)
    expect(message).toContain('not valid Base64')
    expect(message).not.toContain('TOPSECRET')
    expect(await evaluate("Test-Path -LiteralPath 'Az:\\#bad'")).toBe('False')
  }, 30000)

  it('a name that is not saved says whose connections were looked at', async () => {
    const message = await evaluate(`Copy-PcItem -LiteralPath 'Az:\\#nope\\a.txt' -Destination ${q(root)} -ErrorVariable e 2>$null; $e[0].Exception.Message`)
    expect(message).toContain('no saved connection "#nope" of the Windows user')
    expect(await evaluate("Test-Path -LiteralPath 'Az:\\#nope'")).toBe('False')
  }, 30000)

  it('explains an expired SAS', async () => {
    await add('old', `${one.url}/shared/s1?sr=c&sp=rl&se=2020-01-01&sig=b2xk`, '-Force')
    await expect(s.request('list', { path: 'Az:\\#old' })).rejects.toThrow(/The SAS of #old expired on/)
  }, 30000)

  it('moving a blob onto itself through another connection keeps it', async () => {
    await add('again', `${one.url}/shared/s1?sr=c&sp=rwdl&sig=${SAS_SIG}`)
    const message = await evaluate(
      `Move-PcItem -LiteralPath 'Az:\\#partner\\in\\s.txt' -Destination 'Az:\\#again\\in' -Force -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message`,
    )
    expect(message).toContain('the same blob')
    // A whole folder, by both kinds of move.
    await evaluate(`Move-PcItem -LiteralPath 'Az:\\#partner\\in' -Destination 'Az:\\#again' -Force -ErrorAction SilentlyContinue`)
    await evaluate(`Move-Item -LiteralPath 'Az:\\#partner\\in' -Destination 'Az:\\#again' -Force -ErrorAction SilentlyContinue`)
    await evaluate(`Move-Item -LiteralPath 'Az:\\#partner\\in\\s.txt' -Destination 'Az:\\#again\\in\\s.txt' -Force -ErrorAction SilentlyContinue`)
    expect(one.state.accounts.get('shared')!.get('s1')!.get('in/s.txt')!.data.toString()).toBe('by sas')
  }, 30000)

  it('F8 on a connection removes the entry and sends nothing to Azure', async () => {
    const before = one.state.requests.length
    expect((await typed(`Remove-Item -LiteralPath 'Az:\\#again','Az:\\#keyed' -Recurse -Force`))?.success).toBe(true)
    expect(one.state.requests.slice(before)).toEqual([])
    expect(await evaluate('(Get-AzureConnection).Name -join ","')).toBe('old,open,partner,typed')
    expect(one.state.accounts.get('shared')!.has('s1')).toBe(true)
    expect(await evaluate(`Remove-Item -LiteralPath 'Az:\\#emulator' -Recurse -Force -ErrorVariable e 2>$null; $e[0].Exception.Message`)).toContain('no saved connection')
  }, 30000)

  it('a damaged entry is a warning and the rest still shows', async () => {
    await evaluate(`cmdkey /generic:${q(prefix + 'damaged')} /user:x /pass:HIDDENPART`)
    expect(names(await s.request('list', { path: 'Az:\\' }))).toContain('#partner')
    const warned = await evaluate("gci 'Az:\\' -WarningVariable w 3>$null | Out-Null; $w -join '|'")
    expect(warned).toContain('#damaged is damaged')
    expect(warned).not.toContain('HIDDENPART')
  }, 30000)

  it('no secret is in the terminal, the history, errors or items', async () => {
    const seen = await evaluate(
      `$Error | Out-String -Width 5000; [Microsoft.PowerShell.PSConsoleReadLine]::GetHistoryItems().CommandLine; Get-History | Out-String -Width 5000; ` +
        `Get-AzureConnection | Format-List * | Out-String -Width 5000; gci 'Az:\\' 3>$null | Format-List * | Out-String -Width 5000; ` +
        `gci 'Az:\\#partner\\in' | Format-List * | Out-String -Width 5000`,
    )
    expect(seen).toContain('#partner')
    for (const text of [seen, output]) for (const secret of [SAS_SIG, decodeURIComponent(SAS_SIG), TEST_KEY]) expect(text).not.toContain(secret)
  }, 30000)
})
