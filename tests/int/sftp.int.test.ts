// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { FakeSftp, makeKey, startFakeAgent, type TestKey } from '../fixtures/fakeSftp'
import { bridgeDir, waitFor } from './helpers'
import type { DriveInfo, Listing } from '../../src/shared/protocol'

// The SFTP: drive (#245) against SSH servers in this process, on loopback. The session gets its own ~/.ssh
// (PWSHCMD_SSH_DIR), hosts file and agent, so nothing of the user's is read or written.
describe('sftp', () => {
  let s: PwshSession
  let server: FakeSftp
  let inner: FakeSftp
  let agent: Awaited<ReturnType<typeof startFakeAgent>>
  let hostKey: TestKey
  let rsaKey: TestKey
  let root: string
  let output = ''
  let n = 0
  const web = 'SFTP:\\web01'
  const ssh = (name: string): string => join(root, '.ssh', name)
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const list = (path: string) => s.request('list', { path })
  const names = (l: Listing): string[] => l.items.map((i) => i.n)

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String -Width 500 | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  /** Types a command and answers its questions: each a text to wait for in what follows, and the keys to send. */
  async function answering(script: string, ...answers: [string, string][]): Promise<{ success: boolean; text: string }> {
    const start = output.length
    let from = start
    const run = typed(script)
    for (const [question, answer] of answers) {
      await expect.poll(() => output.indexOf(question, from), { timeout: 20000, message: `question: ${question}` }).toBeGreaterThanOrEqual(0)
      from = output.indexOf(question, from) + question.length
      s.write(`${answer}\r`)
    }
    return { success: (await run)?.success === true, text: output.slice(start) }
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-sftp-')))
    mkdirSync(join(root, '.ssh'))
    hostKey = makeKey('ed25519')
    rsaKey = makeKey('rsa')
    const user = makeKey('ed25519')
    const locked = makeKey('ed25519', 'open sesame')
    const held = makeKey('ed25519')
    writeFileSync(ssh('id_user'), user.private)
    writeFileSync(ssh('id_locked'), locked.private)
    writeFileSync(ssh('id_held.pub'), `${held.public} me@pc\n`)

    server = new FakeSftp([hostKey.private, rsaKey.private])
      .dir('/home').dir('/home/me').dir('/var').dir('/var/log').dir('/secret').dir('/empty')
      .file('/hello.txt', 'hello over ssh\n').file('/var/log/a.log', 'A').file('/var/log/ü #[1].txt', 'umlaut')
      .file('/var/big.bin', Buffer.alloc(3 * 1024 * 1024, 'x'))
      .link('/log', 'var/log').link('/gone', '/nowhere').link('/greet', '/hello.txt').fifo('/pipe')
    server.denied.add('/secret')
    server.users.set('me', { key: user.blob })
    server.users.set('locked', { key: locked.blob })
    server.users.set('held', { key: held.blob })
    server.users.set('pw', { password: 'Pw-1-secret' })
    server.users.set('pw2', { password: 'Pw-2-secret' })
    server.users.set('otp', { question: { text: 'Verification code: ', echo: false, answer: '123456' } })
    await server.start()
    inner = await new FakeSftp([hostKey.private]).file('/inner.txt', 'behind').dir('/home').dir('/home/me').start()
    inner.users.set('me', { key: user.blob })
    server.forwards.set('inner.test:22', inner.port)
    agent = await startFakeAgent(`\\\\.\\pipe\\pwshcmd-sftp-${randomUUID()}`)

    const here = `HostName 127.0.0.1\n  Port ${server.port}`
    writeFileSync(ssh('config'), [
      'Host web01', `  ${here}`, '  User me', '  IdentityFile ~/.ssh/id_user',
      'Host locked', `  ${here}`, '  User locked', '  IdentityFile ~/.ssh/id_locked',
      'Host held', `  ${here}`, '  User held', '  IdentityFile ~/.ssh/id_held', '  IdentitiesOnly yes',
      'Host pw', `  ${here}`, '  User pw',
      'Host pw2', `  ${here}`, '  User pw2',
      'Host otp', `  ${here}`, '  User otp',
      'Host new', `  ${here}`, '  User me', '  IdentityFile ~/.ssh/id_user', '  HostKeyAlias new.test',
      'Host changed', `  ${here}`, '  User me', '  IdentityFile ~/.ssh/id_user', '  HostKeyAlias changed.test',
      'Host rsaonly', `  ${here}`, '  User me', '  IdentityFile ~/.ssh/id_user', '  HostKeyAlias rsa.test',
      'Host inner', '  HostName inner.test', '  User me', '  IdentityFile ~/.ssh/id_user', '  ProxyJump web01',
      'Host down', '  HostName 127.0.0.1', '  Port 1',
      'Host *', '  UserKnownHostsFile ~/.ssh/known_hosts', '',
    ].join('\n'))
    writeFileSync(ssh('known_hosts'), [
      `[127.0.0.1]:${server.port} ${hostKey.public}`,
      `inner.test ${hostKey.public}`,
      `[rsa.test]:${server.port} ${rsaKey.public}`,
      `[changed.test]:${server.port} ${makeKey('ed25519').public}`, '',
    ].join('\n'))

    const env: Record<string, string> = {
      PWSHCMD_SSH_DIR: join(root, '.ssh'),
      PWSHCMD_SFTP_HOSTS_FILE: join(root, 'sftp-hosts.json'),
      SSH_AUTH_SOCK: agent.pipe,
    }
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
    Object.assign(process.env, env)
    agent.keys.push(held)
    try {
      s = new PwshSession({ bridgeDir, cwd: root, cols: 200, rows: 30 })
      s.on('data', (d: string) => (output += d))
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
    try {
      if (s) await evaluate("'pw', 'pw2' | ForEach-Object { Remove-SftpCredential $_ 3>$null }")
    } finally {
      s?.dispose()
      agent?.close()
      await server?.close()
      await inner?.close()
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {
        // pwsh may still hold its folder
      }
    }
  }, 60000)

  it('lists the hosts without connecting', async () => {
    const l = await list('SFTP:\\')
    expect(l).toMatchObject({ provider: 'SFTP', path: 'SFTP:\\', parent: null })
    expect(names(l)).toEqual(['changed', 'down', 'held', 'inner', 'locked', 'new', 'otp', 'pw', 'pw2', 'rsaonly', 'web01'])
    expect(server.connections).toBe(0)
    const drives = (await s.request('drives', {})) as DriveInfo[]
    expect(drives.find((d) => d.name === 'SFTP')).toMatchObject({ provider: 'SFTP', path: 'SFTP:\\' })
  }, 30000)

  it('signs in with a key file and lists folders, links and odd names', async () => {
    const l = await list(web)
    expect(l).toMatchObject({ provider: 'SFTP', path: web, parent: 'SFTP:\\' })
    expect(l.items.filter((i) => i.d).map((i) => i.n)).toEqual(['empty', 'home', 'log', 'secret', 'var'])
    expect(l.items.filter((i) => !i.d).map((i) => i.n)).toEqual(['gone', 'greet', 'hello.txt', 'pipe'])
    expect(l.items.find((i) => i.n === 'hello.txt')!.s).toBe(15)
    expect(l.items.find((i) => i.n === 'greet')!.s).toBe(15)
    expect(names(await list(`${web}\\log`))).toEqual(['a.log', 'ü #[1].txt'])
    expect(names(await list(`${web}\\empty`))).toEqual([])
    expect(await evaluate(`(Get-Item '${web}\\log').Target; (Get-Item '${web}\\hello.txt').Mode; (Get-Item '${web}\\hello.txt').Url`))
      .toBe(`/var/log\r\nrw-r--r--\r\nsftp://me@127.0.0.1:${server.port}/hello.txt`)
    expect(server.connections).toBe(1)
  }, 30000)

  it('cd, gci and Get-Content in the terminal', async () => {
    expect((await typed(`cd ${q(`${web}\\var\\log`)}`))?.success).toBe(true)
    try {
      expect(await evaluate('(Get-Location).Path')).toBe(`${web}\\var\\log`)
      expect(await evaluate("(gci).Name -join ','")).toBe('a.log,ü #[1].txt')
      expect(await evaluate("Get-Content -LiteralPath 'ü #[1].txt'")).toBe('umlaut')
      expect(await evaluate('Test-Path A.LOG')).toBe('False')
      // Up to the host and the root, as Backspace in a panel does.
      await typed('cd ..; cd ..')
      expect(await evaluate('(Get-Location).Path')).toBe(web)
      expect((await typed('Set-Location -LiteralPath (Get-SftpHome web01)'))?.success).toBe(true)
      expect(await evaluate('(Get-Location).Path')).toBe(`${web}\\home\\me`)
    } finally {
      await typed(`cd ${q(root)}`)
    }
  }, 30000)

  it('reads files for the viewer, in ranges, and copies to disk', async () => {
    expect(await s.request('read', { path: `${web}\\greet`, max: 100 })).toMatchObject({ text: 'hello over ssh\n' })
    server.reads.length = 0
    await s.request('read', { path: `${web}\\var\\big.bin`, max: 1000 })
    // Not the whole file for its first bytes.
    expect(Math.max(...server.reads.map((r) => r.offset))).toBeLessThan(2 * 1024 * 1024)
    mkdirSync(join(root, 'disk'))
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${web}\\var`)} -Destination ${q(join(root, 'disk'))}`))?.success).toBe(true)
    expect(readFileSync(join(root, 'disk', 'var', 'log', 'ü #[1].txt'), 'utf8')).toBe('umlaut')
    expect(readFileSync(join(root, 'disk', 'var', 'big.bin')).length).toBe(3 * 1024 * 1024)
  }, 60000)

  it('changes nothing on the host', async () => {
    writeFileSync(join(root, 'up.txt'), 'up')
    expect((await typed(`Copy-PcItem -LiteralPath ${q(join(root, 'up.txt'))} -Destination ${q(web)}`))?.success).toBe(false)
    for (const c of [`Remove-Item '${web}\\hello.txt'`, `New-Item -ItemType Directory '${web}\\x'`, `Rename-Item '${web}\\hello.txt' y`, `Set-Content '${web}\\hello.txt' z`])
      expect(await evaluate(`try { ${c} -ErrorAction Stop } catch { "$_" }`)).toContain('read-only for now')
    expect(await evaluate("try { Remove-Item 'SFTP:\\web01' -Recurse -ErrorAction Stop } catch { \"$_\" }")).toContain('Remove-SftpHost')
    expect(server.nodes.get('/hello.txt')!.data.toString()).toBe('hello over ssh\n')
  }, 30000)

  it('names what went wrong', async () => {
    await expect(list(`${web}\\secret`)).rejects.toThrow('web01 denied access to /secret')
    await expect(list(`${web}\\nope`)).rejects.toThrow()
    await expect(list('SFTP:\\down')).rejects.toThrow('Cannot connect to down (127.0.0.1:1)')
    await expect(list('SFTP:\\unlisted')).rejects.toThrow()
  }, 60000)

  it('opens a dropped connection again', async () => {
    await list(web)
    const before = server.connections
    server.drop()
    expect(names(await list(`${web}\\var`))).toEqual(['log', 'big.bin'])
    expect(server.connections).toBe(before + 1)
  }, 30000)

  it('signs in with the agent: the key the .pub file names', async () => {
    expect(names(await list('SFTP:\\held\\var\\log'))).toContain('a.log')
    expect(agent.signed).toBe(1)
  }, 30000)

  it('knows a link without a listing of its folder', async () => {
    // Nothing listed these folders on this host, so the server is asked for the items themselves.
    const item = (path: string) => evaluate(`Get-Item 'SFTP:\\held\\${path}' | ForEach-Object { "$($_.Kind) $($_.IsLink) $($_.Target)" }`)
    expect(await item('log')).toBe('Folder True /var/log')
    expect(await item('greet')).toBe('File True /hello.txt')
    expect(await item('hello.txt')).toBe('File False')
    expect(await item('log\\a.log')).toBe('File False')
  }, 30000)

  it('asks for a passphrase in the terminal only', async () => {
    await expect(list('SFTP:\\locked')).rejects.toThrow(/needs its passphrase: run Connect-SftpHost locked, then Ctrl\+R/)
    const { success, text } = await answering('Connect-SftpHost locked', ['Enter to skip): ', 'wrong'], ['Enter to skip): ', 'open sesame'])
    expect(success).toBe(true)
    expect(text).toContain('The passphrase does not open the key.')
    expect(text).toContain('Connected to locked')
    expect(text).not.toContain('open sesame')
    expect(names(await list('SFTP:\\locked'))).toContain('hello.txt')
  }, 60000)

  it('asks for a password, saves it when told to, and forgets it', async () => {
    await expect(list('SFTP:\\pw')).rejects.toThrow(/did not accept the sign-in \(password\): run Connect-SftpHost pw, then Ctrl\+R/)
    expect(server.attempts.filter((a) => a === 'pw password')).toEqual([])
    const { success, text } = await answering('Connect-SftpHost pw',
      ['Password for pw@127.0.0.1: ', 'nope'], ['Password for pw@127.0.0.1: ', 'Pw-1-secret'], ['Credential Manager? [y/N] ', 'y'])
    expect(success).toBe(true)
    expect(text).toContain('Permission denied, please try again.')
    expect(text).not.toContain('Pw-1-secret')
    expect(names(await list('SFTP:\\pw'))).toContain('hello.txt')
    // The dropped connection comes back without a question.
    server.drop()
    expect(names(await list('SFTP:\\pw'))).toContain('hello.txt')
    expect((await typed('Remove-SftpCredential pw'))?.success).toBe(true)
    expect(await evaluate('Remove-SftpCredential pw 3>&1')).toContain('No password is saved for pw')
    expect(existsSync(join(root, 'sftp-hosts.json')) ? readFileSync(join(root, 'sftp-hosts.json'), 'utf8') : '').not.toContain('Pw-1-secret')
  }, 60000)

  it('sends a refused password only once', async () => {
    await answering('Connect-SftpHost pw2', ['Password for pw2@127.0.0.1: ', 'Pw-2-secret'], ['Credential Manager? [y/N] ', 'n'])
    server.users.set('pw2', { password: 'changed on the server' })
    server.drop()
    server.attempts.length = 0
    await expect(list('SFTP:\\pw2')).rejects.toThrow('run Connect-SftpHost pw2')
    // Past the time a failure is remembered.
    await new Promise((r) => setTimeout(r, 5500))
    await expect(list('SFTP:\\pw2')).rejects.toThrow('run Connect-SftpHost pw2')
    expect(server.attempts.filter((a) => a.startsWith('pw2 '))).toEqual(['pw2 password'])
  }, 60000)

  it('passes on the server\'s own question', async () => {
    await expect(list('SFTP:\\otp')).rejects.toThrow('run Connect-SftpHost otp')
    const { success, text } = await answering('Connect-SftpHost otp', ['Verification code: ', '123456'])
    expect(success).toBe(true)
    // A one-time code is no password: nothing offers to save it.
    expect(text).not.toContain('Credential Manager')
    expect(text).not.toContain('123456')
    expect(names(await list('SFTP:\\otp'))).toContain('hello.txt')
  }, 60000)

  it('asks before it trusts a new host key', async () => {
    const before = readFileSync(ssh('known_hosts'), 'utf8')
    await expect(list('SFTP:\\new')).rejects.toThrow('The host key of new is not known yet: run Connect-SftpHost new, then Ctrl+R.')
    const no = await answering('Connect-SftpHost new', ['known_hosts? [y/N] ', ''])
    expect(no.success).toBe(false)
    expect(no.text).toMatch(/ssh-ed25519 key fingerprint is SHA256:[A-Za-z0-9+/]{43}\./)
    expect(readFileSync(ssh('known_hosts'), 'utf8')).toBe(before)
    expect((await answering('Connect-SftpHost new', ['known_hosts? [y/N] ', 'y'])).success).toBe(true)
    expect(readFileSync(ssh('known_hosts'), 'utf8')).toBe(`${before}[new.test]:${server.port} ${hostKey.public}\n`)
    expect(names(await list('SFTP:\\new'))).toContain('hello.txt')
  }, 60000)

  it('refuses a changed host key', async () => {
    const before = readFileSync(ssh('known_hosts'), 'utf8')
    const attempts = server.attempts.length
    await expect(list('SFTP:\\changed')).rejects.toThrow('REMOTE HOST IDENTIFICATION HAS CHANGED')
    // The command asks nothing and does not connect either.
    const { success, text } = await answering('Connect-SftpHost changed')
    expect(success).toBe(false)
    expect(text).toContain('ssh-keygen -R')
    expect(text).not.toContain('[y/N]')
    expect(server.attempts.length).toBe(attempts)
    expect(readFileSync(ssh('known_hosts'), 'utf8')).toBe(before)
  }, 60000)

  it('asks the server for the key type it knows', async () => {
    expect(names(await list('SFTP:\\rsaonly'))).toContain('hello.txt')
  }, 30000)

  it('goes through a jump host', async () => {
    expect(names(await list('SFTP:\\inner'))).toEqual(['home', 'inner.txt'])
    expect(await s.request('read', { path: 'SFTP:\\inner\\inner.txt', max: 100 })).toMatchObject({ text: 'behind' })
  }, 30000)

  it('remembers added hosts and forgets them, and never writes the config', async () => {
    const config = readFileSync(ssh('config'), 'utf8')
    expect((await typed('Add-SftpHost someone@example.test:2222 | Out-Null'))?.success).toBe(true)
    expect(names(await list('SFTP:\\'))).toContain('someone@example.test#2222')
    expect((await typed("New-Item -ItemType Directory 'SFTP:\\other@example.test' | Out-Null"))?.success).toBe(true)
    expect(JSON.parse(readFileSync(join(root, 'sftp-hosts.json'), 'utf8'))).toEqual({ hosts: ['someone@example.test:2222', 'other@example.test'] })
    expect((await typed("Remove-SftpHost 'SFTP:\\someone@example.test#2222', other@example.test"))?.success).toBe(true)
    expect(names(await list('SFTP:\\')).filter((x) => x.includes('example'))).toEqual([])
    expect(await evaluate('try { Add-SftpHost "-oProxyCommand=x" -ErrorAction Stop } catch { "$_" }')).toContain('Not a host')
    expect(readFileSync(ssh('config'), 'utf8')).toBe(config)
  }, 30000)

  it('offers its commands: add a host in a dialog, connect to and go home on the host at the cursor', async () => {
    const none = { dir: root, provider: 'FileSystem', selected: [], cursor: null }
    const script = async (name: string): Promise<string> => `& { ${await evaluate(`($__pcKeys.commands | Where-Object { $_.name -eq '${name}' }).script`)} }`
    const opened = waitFor(s, 'dialog')
    await typed(await script('sftp-add-host'))
    const { id } = await opened
    const ok = (values: Record<string, string | number>) => s.request('dialogOk', { dialog: id, values })
    await expect(ok({ Computer: '-oProxyCommand=x', User: 'me', Port: 22 })).rejects.toThrow(/Not a host/)
    expect((await ok({ Computer: 'dlg.test', User: 'me', Port: 2222 }))?.success).toBe(true)
    expect(names(await list('SFTP:\\'))).toContain('me@dlg.test#2222')
    expect((await typed('Remove-SftpHost me@dlg.test:2222'))?.success).toBe(true)

    s.setSelection({ dir: 'SFTP:\\', provider: 'SFTP', selected: [], cursor: web }, none)
    try {
      const run = await answering(await script('sftp-connect'))
      expect(run.success).toBe(true)
      expect(run.text).toContain('Connected to web01')
      expect((await typed(await script('sftp-home')))?.success).toBe(true)
      expect(await evaluate('(Get-Location).Path')).toBe(`${web}\\home\\me`)
    } finally {
      s.setSelection(none, none)
      await typed(`cd ${q(root)}`)
    }
  }, 60000)

  it('shows the format view', async () => {
    const l = await s.request('list', { path: web, format: true })
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Mode', 'LastWriteTime', 'Length', 'Kind', 'Name', 'Details'])
    expect(l.items.find((i) => i.n === 'log')!.f?.at(-1)).toBe('-> /var/log')
  }, 30000)
})
