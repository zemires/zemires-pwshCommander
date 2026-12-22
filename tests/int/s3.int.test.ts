// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { startFakeS3 } from '../fixtures/fakeS3'
import { bridgeDir, waitFor, withClipboard } from './helpers'
import type { BridgeEvent, DriveInfo, Listing, OverwriteAnswer } from '../../src/shared/protocol'

describe('s3', () => {
  let s: PwshSession
  let fake: Awaited<ReturnType<typeof startFakeS3>>
  let root: string
  let n = 0
  const dev = 'S3:\\dev'
  const data = `${dev}\\data`
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const names = (l: Listing): [string, boolean][] => l.items.map((i): [string, boolean] => [i.n, i.d]).sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1))
  const disk = (...parts: string[]): string => join(root, 'disk', ...parts)
  const files = (tree: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(tree)) {
      mkdirSync(dirname(disk(rel)), { recursive: true })
      writeFileSync(disk(rel), content)
    }
  }
  const obj = (bucket: string, key: string): string | undefined => fake.state.buckets.get(bucket)?.get(key)?.data.toString('utf8')
  const keys = (bucket: string): string[] => [...(fake.state.buckets.get(bucket)?.keys() ?? [])].sort()
  const AWS_VARS = ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE',
    'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3', 'PWSHCMD_AWS_TEST_URL', 'PWSHCMD_S3_BUCKETS_FILE', 'PATH']

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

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
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-s3-')))
    fake = await startFakeS3()
    fake.state.put('data', 'f.txt', 'hello')
    fake.state.put('data', 'dir/', '')
    fake.state.put('data', 'dir/x.txt', 'x')
    fake.state.put('data', 'a[1].txt', 'w')
    for (let i = 1; i <= 5; i++) fake.state.put('many', `b${i}.txt`, String(i))
    for (const b of ['up', 'big', 'ow', 'mv', 'del', 'f7', 'ren']) fake.state.bucket(b)
    fake.state.put('hidden', 'h.txt', 'h')
    fake.state.regions.set('hidden', 'eu-west-3')
    // The shared config (never the user's): keys, a key that may not list buckets, an aws login profile whose
    // credentials only the (fake) CLI gives, and an SSO profile without a cached session.
    writeFileSync(join(root, 'config'), [
      '[profile dev]', 'region = eu-north-1',
      '[profile limited]', 'region = eu-north-1',
      '[profile cli]', 'login_session = arn:aws:iam::123456789012:user/pwshcmd-test', 'region = eu-north-1',
      '[profile sso-dev]', 'sso_session = pwshcmd-test-corp', 'sso_account_id = 123456789012', 'sso_role_name = Dev', 'region = eu-north-1',
      '[sso-session pwshcmd-test-corp]', 'sso_region = eu-north-1', 'sso_start_url = https://example.awsapps.com/start', '',
    ].join('\n'))
    writeFileSync(join(root, 'credentials'), [
      '[dev]', 'aws_access_key_id = AKIDINTTEST00001', 'aws_secret_access_key = int-secret-1',
      '[limited]', 'aws_access_key_id = AKIDLIMITED00001', 'aws_secret_access_key = limited-secret', '',
    ].join('\n'))
    // A fake AWS CLI first on PATH: export-credentials works for profile cli only.
    mkdirSync(join(root, 'bin'))
    writeFileSync(join(root, 'bin', 'aws.cmd'), [
      '@echo off',
      'if "%~4"=="cli" (',
      '  echo {"Version": 1, "AccessKeyId": "ASIACLITEST00001", "SecretAccessKey": "cli-secret", "SessionToken": "cli-token", "Expiration": "2099-01-01T00:00:00Z"}',
      '  exit /b 0',
      ')',
      'echo Error when retrieving token from sso: Token has expired and refresh failed 1>&2',
      'exit /b 255', '',
    ].join('\r\n'))
    const saved = Object.fromEntries(AWS_VARS.map((k) => [k, process.env[k]]))
    for (const k of AWS_VARS) if (k !== 'PATH') delete process.env[k]
    process.env.AWS_CONFIG_FILE = join(root, 'config')
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(root, 'credentials')
    process.env.PWSHCMD_AWS_TEST_URL = fake.url
    process.env.PWSHCMD_S3_BUCKETS_FILE = join(root, 's3-buckets.json')
    process.env.PATH = `${join(root, 'bin')};${saved.PATH ?? ''}`
    try {
      s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
      const hello = waitFor(s, 'hello', 30000)
      const plugins = waitFor(s, 'plugins', 30000)
      await s.start()
      await hello
      await plugins
    } finally {
      for (const [k, v] of Object.entries(saved))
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
    const top = await s.request('list', { path: 'S3:\\' })
    expect(top).toMatchObject({ provider: 'S3', path: 'S3:\\', parent: null })
    expect(names(top)).toEqual([['cli', true], ['dev', true], ['limited', true], ['sso-dev', true]])
    expect(names(await s.request('list', { path: dev })).filter(([b]) => ['data', 'many'].includes(b))).toEqual([['data', true], ['many', true]])
    const l = await s.request('list', { path: data })
    expect(l).toMatchObject({ provider: 'S3', path: data, parent: dev })
    expect(names(l)).toEqual([['a[1].txt', false], ['dir', true], ['f.txt', false]])
    expect(l.items.find((i) => i.n === 'f.txt')!.s).toBe(5)
    // The folder's marker object is the folder, not a file in it.
    expect(names(await s.request('list', { path: `${data}\\dir` }))).toEqual([['x.txt', false]])
    // Every request was signed by the profile's key.
    expect(fake.state.requests.every((r) => r.key === 'AKIDINTTEST00001')).toBe(true)
  }, 30000)

  it('cd and gci in the terminal', async () => {
    expect((await typed(`cd ${q(data)}`))?.success).toBe(true)
    try {
      expect(await evaluate('(Get-Location).Path')).toBe(data)
      expect(await evaluate("(gci).Name -join ','")).toBe('dir,a[1].txt,f.txt')
      expect(await evaluate("(gci dir).Name -join ','")).toBe('x.txt')
      expect(await evaluate('Get-Content -LiteralPath f.txt')).toBe('hello')
      expect(await evaluate(`Test-Path -LiteralPath ${q(`${data}\\a[1].txt`)}`)).toBe('True')
      expect(await evaluate(`Test-Path -LiteralPath ${q(`${data}\\nope.txt`)}`)).toBe('False')
    } finally {
      await typed(`cd ${q(root)}`)
    }
  }, 30000)

  it('pages large folders', async () => {
    fake.state.pageSize = 2
    try {
      const before = fake.state.requests.length
      expect(names(await s.request('list', { path: `${dev}\\many` })).length).toBe(5)
      expect(fake.state.requests.slice(before).filter((r) => r.url.startsWith('/many/?') && r.url.includes('continuation-token=')).length).toBe(2)
    } finally {
      fake.state.pageSize = 1000
    }
  }, 30000)

  it('shows the format view and the drive', async () => {
    const l = await s.request('list', { path: data, format: true })
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind', 'Length', 'LastWriteTime', 'Region', 'StorageClass', 'Credentials', 'Uri'])
    expect(l.items[l.items.findIndex((i) => i.n === 'f.txt')].f?.slice(0, 3)).toEqual(['f.txt', 'Object', '5'])
    const drives = (await s.request('drives', {})) as DriveInfo[]
    expect(drives.find((d) => d.name === 'S3')).toMatchObject({ provider: 'S3', path: 'S3:\\', description: 'Amazon S3' })
  }, 30000)

  it('copies a folder from disk into a bucket and back, with a Mark of the Web', async () => {
    files({ 'tree/a.txt': 'alpha', 'tree/sub/b.txt': 'beta' })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('tree'))} -Destination ${q(`${dev}\\up`)}`))?.success).toBe(true)
    expect(obj('up', 'tree/a.txt')).toBe('alpha')
    expect(obj('up', 'tree/sub/b.txt')).toBe('beta')
    expect(fake.state.buckets.get('up')!.get('tree/a.txt')!.contentType).toBe('text/plain')
    mkdirSync(disk('back'), { recursive: true })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${dev}\\up\\tree`)} -Destination ${q(disk('back'))}`))?.success).toBe(true)
    expect(readFileSync(disk('back', 'tree', 'sub', 'b.txt'), 'utf8')).toBe('beta')
    expect(readFileSync(disk('back', 'tree', 'a.txt') + ':Zone.Identifier', 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n')
  }, 30000)

  it('uploads a large file in parts and reads it back in ranges', async () => {
    const big = Buffer.alloc(9 * 1024 * 1024 + 7)
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff
    mkdirSync(disk('big'), { recursive: true })
    writeFileSync(disk('big', 'big.bin'), big)
    const before = fake.state.requests.length
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('big', 'big.bin'))} -Destination ${q(`${dev}\\big`)}`))?.success).toBe(true)
    expect(fake.state.buckets.get('big')!.get('big.bin')!.data.equals(big)).toBe(true)
    expect(fake.state.requests.slice(before).filter((r) => r.url.includes('partNumber=')).length).toBe(2)
    expect(fake.state.uploads.size).toBe(0)
    mkdirSync(disk('bigback'), { recursive: true })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${dev}\\big\\big.bin`)} -Destination ${q(disk('bigback'))}`))?.success).toBe(true)
    expect(readFileSync(disk('bigback', 'big.bin')).equals(big)).toBe(true)
  }, 60000)

  it('asks before overwriting an object', async () => {
    files({ 'ow/a.txt': 'newer' })
    fake.state.put('ow', 'a.txt', 'old')
    const cmd = `Copy-PcItem -LiteralPath ${q(disk('ow', 'a.txt'))} -Destination ${q(`${dev}\\ow`)}`
    const skipped = await answering('skip', () => typed(cmd))
    expect(skipped.result?.success).toBe(true)
    expect(skipped.asked.map((e) => [e.target, e.src.size, e.dst.size])).toEqual([[`${dev}\\ow\\a.txt`, 5, 3]])
    expect(obj('ow', 'a.txt')).toBe('old')
    const forced = await answering('cancel', () => typed(`${cmd} -Force`))
    expect(forced.asked).toEqual([])
    expect(obj('ow', 'a.txt')).toBe('newer')
  }, 30000)

  it('moves a file into S3, deletes a folder, makes a folder', async () => {
    files({ 'mv/m.txt': 'moved' })
    expect((await typed(`Move-PcItem -LiteralPath ${q(disk('mv', 'm.txt'))} -Destination ${q(`${dev}\\mv`)}`))?.success).toBe(true)
    expect(obj('mv', 'm.txt')).toBe('moved')
    expect(existsSync(disk('mv', 'm.txt'))).toBe(false)

    fake.state.put('del', 'd/a.txt', 'a')
    fake.state.put('del', 'd/e/b.txt', 'b')
    fake.state.put('del', 'keep.txt', 'k')
    expect((await typed(`Remove-Item -LiteralPath ${q(`${dev}\\del\\d`)} -Recurse -Force`))?.success).toBe(true)
    expect(keys('del')).toEqual(['keep.txt'])

    expect((await typed(`New-Item -ItemType Directory -Path ${q(`${dev}\\f7\\v`)} | Out-Null`))?.success).toBe(true)
    expect(keys('f7')).toEqual(['v/'])
    expect(names(await s.request('list', { path: `${dev}\\f7` }))).toEqual([['v', true]])
  }, 30000)

  it('renames inside S3 without downloading', async () => {
    fake.state.put('ren', 'old.txt', 'r')
    fake.state.put('ren', 'd/x.txt', 'x')
    const before = fake.state.requests.length
    expect((await typed(`Rename-Item -LiteralPath ${q(`${dev}\\ren\\old.txt`)} -NewName new.txt`))?.success).toBe(true)
    expect((await typed(`Rename-Item -LiteralPath ${q(`${dev}\\ren\\d`)} -NewName e`))?.success).toBe(true)
    expect(keys('ren')).toEqual(['e/', 'e/x.txt', 'new.txt'])
    expect(fake.state.requests.slice(before).filter((r) => r.method === 'GET' && /^\/ren\/[^?]/.test(r.url))).toEqual([])
  }, 30000)

  it('remembers a bucket opened by path when the profile cannot list buckets', async () => {
    await expect(s.request('list', { path: 'S3:\\limited' })).rejects.toThrow(/cannot list buckets \(s3:ListAllMyBuckets\)/)
    expect(names(await s.request('list', { path: 'S3:\\limited\\hidden' }))).toEqual([['h.txt', false]])
    expect(readFileSync(join(root, 's3-buckets.json'), 'utf8')).toContain('"hidden"')
    expect(names(await s.request('list', { path: 'S3:\\limited' }))).toEqual([['hidden', true]])
    expect(await evaluate("(Get-Item -LiteralPath 'S3:\\limited\\hidden').Region")).toBe('eu-west-3')
    expect(await evaluate("Remove-S3RememberedBucket -LiteralPath 'S3:\\limited\\hidden'; 'ok'")).toBe('ok')
    await expect(s.request('list', { path: 'S3:\\limited' })).rejects.toThrow(/cannot list buckets/)
  }, 30000)

  it('gets credentials from the AWS CLI when its own source has none', async () => {
    const before = fake.state.requests.length
    expect(names(await s.request('list', { path: 'S3:\\cli\\many' })).length).toBe(5)
    expect(fake.state.requests.slice(before).every((r) => r.key === 'ASIACLITEST00001')).toBe(true)
  }, 30000)

  it('names the sign-in command when a profile has no credentials', async () => {
    await expect(s.request('list', { path: 'S3:\\sso-dev' })).rejects.toThrow(
      'AWS sign-in for profile sso-dev has expired or is missing: run aws sso login --profile sso-dev, then Ctrl+R.',
    )
  }, 30000)

  it('says why a bucket does not open: expired session, no sign-in', async () => {
    await s.request('list', { path: dev })
    fake.state.expired.add('AKIDINTTEST00001')
    try {
      await expect(s.request('list', { path: data })).rejects.toThrow(/^ExpiredToken: The provided token has expired\. \(bucket data\)$/)
    } finally {
      fake.state.expired.clear()
    }
    // The bucket's path does not even resolve here: the message comes without PowerShell's "The running command stopped…".
    await expect(s.request('list', { path: 'S3:\\sso-dev\\data' })).rejects.toThrow(/^AWS sign-in for profile sso-dev has expired or is missing: /)
  }, 30000)

  it('makes presigned URLs that S3 accepts', async () => {
    const url = await evaluate("[PwshCommander.S3.S3Presign]::Url('S3:\\dev\\data\\f.txt', 600)")
    expect(url).toContain('X-Amz-Expires=600')
    expect(url).not.toContain('int-secret-1')
    const r = await fetch(url)
    expect(r.status).toBe(200)
    expect(await r.text()).toBe('hello')
  }, 30000)

  it('Copy S3 URI copies the s3:// address', async () => {
    s.setSelection(
      { dir: data, provider: 'S3', selected: [`${data}\\f.txt`], cursor: `${data}\\f.txt` },
      { dir: root, provider: 'FileSystem', selected: [], cursor: null },
    )
    try {
      const script = await evaluate("($__pcKeys.menu | Where-Object { $_.title -eq 'Copy S3 URI' }).script")
      expect(await evaluate("$selPaths -join '|'")).toBe(`S3:\\dev\\data\\f.txt`)
      expect(await evaluate("(Get-Item -LiteralPath $selPaths).Uri")).toBe('s3://data/f.txt')
      await withClipboard(async () => {
        expect((await typed(`& { ${script} }`))?.success).toBe(true)
        expect(await evaluate('Get-Clipboard -Raw')).toBe('s3://data/f.txt')
      })
    } finally {
      s.setSelection(
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
      )
    }
  }, 30000)
})
