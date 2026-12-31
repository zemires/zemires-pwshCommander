// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { FakeSftp, makeKey, startFakeAgent, type TestKey } from '../fixtures/fakeSftp'
import { bridgeDir, waitFor } from './helpers'
import type { BridgeEvent, DriveInfo, Listing } from '../../src/shared/protocol'

// The SFTP: drive (#245, changes #246, terminal and edit #247) against SSH servers in this process, on loopback. The session gets its own ~/.ssh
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
  const edits = (): string => join(root, 'temp', 'pwshCommander', 'edit')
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
    // As OpenSSH; web01's server offers nothing beyond SFTP 3.
    for (const e of ['posix-rename@openssh.com', 'copy-data']) inner.extensions.add(e)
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

    // Edit-PcItem's copies: what a session that ended left, and the editor of the app's settings.
    // Size and time as sent (1 700 000 000 s, in ticks since the year 1), and another size.
    for (const [name, state] of [['done', '4 638355968000000000'], ['unsent', '3 638355968000000000']]) {
      const folder = join(edits(), `999999999-${name}`)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'x.txt'), 'text')
      utimesSync(join(folder, 'x.txt'), 1_700_000_000, 1_700_000_000)
      writeFileSync(`${folder}.state`, state)
    }
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'app', 'config.json'), JSON.stringify({ editor: '$global:edited = {path}', editorInTerminal: false }))
    const env: Record<string, string> = {
      TMP: join(root, 'temp'),
      TEMP: join(root, 'temp'),
      PWSHCMD_SSH_DIR: join(root, '.ssh'),
      PWSHCMD_SFTP_HOSTS_FILE: join(root, 'sftp-hosts.json'),
      SSH_AUTH_SOCK: agent.pipe,
    }
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
    Object.assign(process.env, env)
    agent.keys.push(held)
    try {
      s = new PwshSession({ bridgeDir, cwd: root, cols: 200, rows: 30, keysPath: join(root, 'app', 'keys.ps1') })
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

  describe.each([['web01', () => server], ['inner', () => inner]] as const)('changes files on %s', (name, get) => {
    const at = (path: string): string => `SFTP:\\${name}\\w${path.replaceAll('/', '\\')}`
    const disk = (...parts: string[]): string => join(root, name, ...parts)
    const has = (path: string): boolean => get().nodes.has(`/w${path}`)
    const text = (path: string): string | undefined => get().nodes.get(`/w${path}`)?.data.toString()
    const parts = (): string[] => [...get().nodes.keys()].filter((p) => /\.pc(part|old)/.test(p))
    const error = (command: string): Promise<string> => evaluate(`try { ${command} -ErrorAction Stop } catch { "$_" }`)

    /** Runs a command, answering every overwrite question alike; returns the questions' targets. */
    async function asked(answer: 'overwrite' | 'skip', script: string): Promise<string[]> {
      const targets: string[] = []
      const on = (e: BridgeEvent): void => {
        if (e.t !== 'overwrite') return
        targets.push(e.target)
        void s.request('overwrite', { ask: e.ask, answer })
      }
      s.on('event', on)
      try {
        expect((await typed(script))?.success).toBe(true)
      } finally {
        s.off('event', on)
      }
      return targets
    }

    beforeAll(async () => {
      // A listing from just before does not hide what somebody else makes on the server.
      await list(`SFTP:\\${name}`)
      get().dir('/w')
      mkdirSync(disk('up', 'sub'), { recursive: true })
      writeFileSync(disk('up', 'a.txt'), 'alpha')
      writeFileSync(disk('up', 'empty.txt'), '')
      writeFileSync(disk('up', 'sub', 'ü #[1].bin'), Buffer.alloc(700_000, 'y'))
      utimesSync(disk('up', 'a.txt'), new Date('2021-02-03T04:05:06Z'), new Date('2021-02-03T04:05:06Z'))
    })

    afterEach(() => {
      expect(parts()).toEqual([])
      expect(get().openFiles).toBe(0)
    })

    it('uploads a folder with its times', async () => {
      expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('up'))} -Destination ${q(at(''))}`))?.success).toBe(true)
      expect(text('/up/a.txt')).toBe('alpha')
      expect(text('/up/empty.txt')).toBe('')
      expect(get().nodes.get('/w/up/sub/ü #[1].bin')!.data.equals(Buffer.alloc(700_000, 'y'))).toBe(true)
      expect(get().nodes.get('/w/up/a.txt')!.mtime).toBe(Date.UTC(2021, 1, 3, 4, 5, 6) / 1000)
      expect(names(await list(at('/up')))).toEqual(['sub', 'a.txt', 'empty.txt'])
    }, 60000)

    it('downloads with the time and a Mark of the Web', async () => {
      expect((await typed(`Copy-PcItem -LiteralPath ${q(at('/up'))} -Destination ${q(disk('down'))}`))?.success).toBe(true)
      expect(readFileSync(disk('down', 'a.txt'), 'utf8')).toBe('alpha')
      expect(statSync(disk('down', 'a.txt')).mtime.toISOString()).toBe('2021-02-03T04:05:06.000Z')
      expect(readFileSync(disk('down', 'a.txt') + ':Zone.Identifier', 'utf8')).toContain('ZoneId=3')
    }, 60000)

    it('asks before it replaces a file, which keeps its permissions', async () => {
      get().file('/w/o.sh', 'old', 0o750)
      writeFileSync(disk('o.sh'), 'new')
      const copy = `Copy-PcItem -LiteralPath ${q(disk('o.sh'))} -Destination ${q(at(''))}`
      expect(await asked('skip', copy)).toEqual([at('/o.sh')])
      expect(text('/o.sh')).toBe('old')
      expect(await asked('overwrite', copy)).toEqual([at('/o.sh')])
      expect(text('/o.sh')).toBe('new')
      expect(get().nodes.get('/w/o.sh')!.mode).toBe(0o750)
      expect(await asked('skip', `${copy} -Force`)).toEqual([])
      // One that nobody may write is replaced all the same, as mv -f does.
      get().file('/w/o.sh', 'old', 0o444)
      expect(await asked('skip', `${copy} -Force`)).toEqual([])
      expect(get().nodes.get('/w/o.sh')).toMatchObject({ mode: 0o444, data: Buffer.from('new') })
    }, 60000)

    it('writes through a link to its target, and deletes and renames the link itself', async () => {
      get().dir('/w/real').file('/w/real/t.txt', 'old').link('/w/lt', 'real/t.txt').link('/w/ld', '/w/real').link('/w/lost', '/w/none')
      writeFileSync(disk('lt'), 'new')
      expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('lt'))} -Destination ${q(at(''))} -Force`))?.success).toBe(true)
      expect(get().nodes.get('/w/lt')!.kind).toBe('link')
      expect(text('/real/t.txt')).toBe('new')
      expect((await typed(`Rename-Item -LiteralPath ${q(at('/ld'))} -NewName ld2`))?.success).toBe(true)
      expect(has('/ld') || !has('/ld2') || !has('/real')).toBe(false)
      expect(await evaluate(`(Get-Item -LiteralPath ${q(at('/lost'))}).IsLink`)).toBe('True')
      expect((await typed(`Remove-Item -LiteralPath ${['/ld2', '/lt', '/lost'].map((p) => q(at(p))).join(',')} -Recurse -Force`))?.success).toBe(true)
      expect(has('/ld2') || has('/lt') || has('/lost')).toBe(false)
      expect(text('/real/t.txt')).toBe('new')
    }, 60000)

    it('makes folders and files, renames, and refuses names that are taken', async () => {
      expect((await typed(`New-Item -ItemType Directory -Path ${q(at('/n/deep'))} | Out-Null`))?.success).toBe(true)
      expect(get().nodes.get('/w/n/deep')!.kind).toBe('dir')
      expect(await error(`New-Item -ItemType Directory -Path ${q(at('/n'))}`)).toContain('already exists')
      await evaluate(`New-Item -ItemType File -Path ${q(at('/n/f.txt'))} -Value 'text'`)
      expect(text('/n/f.txt')).toBe('text')
      expect((await typed(`Rename-Item -LiteralPath ${q(at('/n/f.txt'))} -NewName F.txt`))?.success).toBe(true)
      expect(has('/n/f.txt')).toBe(false)
      get().file('/w/n/g.txt', 'other')
      expect(await error(`Rename-Item -LiteralPath ${q(at('/n/F.txt'))} -NewName g.txt`)).toContain('already exists')
      expect(text('/n/g.txt')).toBe('other')
      expect(await error(`Set-Content -LiteralPath ${q(at('/n/g.txt'))} -Value z`)).toContain('not supported')
    }, 60000)

    it('moves within the host by renaming, and copies there', async () => {
      get().dir('/w/m1').dir('/w/m1/f').file('/w/m1/f/x', 'x', 0o755).link('/w/m1/f/up', '..').dir('/w/m2')
      get().changes.length = 0
      expect((await typed(`Move-PcItem -LiteralPath ${q(at('/m1/f'))} -Destination ${q(at('/m2'))}`))?.success).toBe(true)
      expect(get().changes).toEqual(['RENAME /w/m1/f /w/m2/f'])
      expect(text('/m2/f/x')).toBe('x')
      get().changes.length = 0
      expect((await typed(`Copy-PcItem -LiteralPath ${q(at('/m2/f/x'))} -Destination ${q(at('/m1/y'))}`))?.success).toBe(true)
      expect(text('/m1/y')).toBe('x')
      // By the server, with the permissions, where it offers that.
      expect(get().changes.some((c) => c.startsWith('COPY /w/m2/f/x /w/m1/y.pcpart-'))).toBe(name === 'inner')
      if (name === 'inner') expect(get().nodes.get('/w/m1/y')!.mode).toBe(0o755)
      await evaluate(`Copy-Item -LiteralPath ${q(at('/m1'))} -Destination ${q(at('/m3'))} -Recurse; Move-Item -LiteralPath ${q(at('/m1/y'))} -Destination ${q(at('/m3/z'))}`)
      expect([text('/m3/y'), text('/m3/z'), has('/m1/y')]).toEqual(['x', 'x', false])
      expect(await error(`Move-Item -LiteralPath ${q(at('/m3'))} -Destination ${q(at('/m3/in'))}`)).toContain('into itself')
    }, 60000)

    it('deletes a folder with everything in it, but nothing links lead to', async () => {
      get().dir('/w/d').dir('/w/d/s').file('/w/d/s/1', '1').file('/w/d/odd\\name', '2').link('/w/d/s/out', '/w/up').fifo('/w/d/pipe')
      expect((await typed(`Remove-Item -LiteralPath ${q(at('/d'))} -Recurse -Force`))?.success).toBe(true)
      expect([...get().nodes.keys()].filter((p) => p === '/w/d' || p.startsWith('/w/d/'))).toEqual([])
      expect(text('/up/a.txt')).toBe('alpha')
      expect(await error(`Remove-Item 'SFTP:\\${name}' -Recurse`)).toContain('Remove-SftpHost')
    }, 60000)

    it('leaves nothing behind when it is stopped with Ctrl+C', async () => {
      writeFileSync(disk('big.bin'), Buffer.alloc(24 * 1024 * 1024, 'z'))
      get().file('/w/big.bin', 'old')
      get().writeDelay = 20
      try {
        const run = typed(`Copy-PcItem -LiteralPath ${q(disk('big.bin'))} -Destination ${q(at(''))} -Force`)
        await expect.poll(parts, { timeout: 20000 }).toHaveLength(1)
        s.write('\x03')
        expect((await run)?.success).toBe(false)
      } finally {
        get().writeDelay = 0
      }
      expect(text('/big.bin')).toBe('old')
    }, 60000)

    it('reports a connection that drops, and cleans up on the next one', async () => {
      get().writeDelay = 20
      try {
        const run = typed(`Copy-PcItem -LiteralPath ${q(disk('big.bin'))} -Destination ${q(at('/dropped.bin'))}`)
        await expect.poll(parts, { timeout: 20000 }).toHaveLength(1)
        get().drop()
        // The files the cut connection had open are closed with it.
        get().openFiles = 0
        get().writeDelay = 0
        expect((await run)?.success).toBe(false)
      } finally {
        get().writeDelay = 0
      }
      expect(has('/dropped.bin')).toBe(false)
    }, 60000)
  })

  it('copies and moves between hosts, also as a job', async () => {
    server.dir('/x').file('/x/one', '1').dir('/x/s').file('/x/s/two', '2')
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${web}\\x`)} -Destination 'SFTP:\\inner\\'`))?.success).toBe(true)
    expect(inner.nodes.get('/x/s/two')!.data.toString()).toBe('2')
    expect((await typed(`Move-PcItem -LiteralPath 'SFTP:\\inner\\x' -Destination ${q(`${web}\\y`)}`))?.success).toBe(true)
    expect(server.nodes.get('/y/s/two')!.data.toString()).toBe('2')
    expect([...inner.nodes.keys()].filter((p) => p.startsWith('/x'))).toEqual([])
    const done = new Promise<{ state: string; errors: number }>((r) => {
      const on = (e: BridgeEvent): void => {
        const j = e.t === 'jobs' ? e.jobs.find((x) => x.name.startsWith('Copy') && !['Running', 'NotStarted'].includes(x.state)) : undefined
        if (!j) return
        s.off('event', on)
        r(j)
      }
      s.on('event', on)
    })
    expect((await typed(`Start-PcJob Copy ${q(`${web}\\y`)} 'SFTP:\\inner\\'`))?.success).toBe(true)
    expect(await done).toMatchObject({ state: 'Completed', errors: 0 })
    expect(inner.nodes.get('/y/one')!.data.toString()).toBe('1')
    // A whole host is not moved.
    expect((await typed(`Move-PcItem -LiteralPath 'SFTP:\\inner' -Destination ${q(`${web}\\y`)}`))?.success).toBe(false)
    expect(inner.nodes.has('/inner.txt')).toBe(true)
  }, 60000)

  it('says where it may not write', async () => {
    writeFileSync(join(root, 'up.txt'), 'up')
    const copy = (to: string) => evaluate(`Copy-PcItem -LiteralPath ${q(join(root, 'up.txt'))} -Destination '${to}' -ErrorAction SilentlyContinue -ErrorVariable e; "$($e[0])"`)
    expect(await copy(`${web}\\secret\\up.txt`)).toBe('web01 denied access to /secret.')
    expect(await copy('SFTP:\\')).toContain('open one first')
    expect([...server.nodes.keys()].filter((p) => p.startsWith('/secret/'))).toEqual([])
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
    expect(names(await list('SFTP:\\inner'))).toEqual(expect.arrayContaining(['home', 'inner.txt']))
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

  it('opens an SSH terminal in the folder', async () => {
    const opened = async (script: string): Promise<{ command: string; title: string }> => {
      const event = waitFor(s, 'newSession')
      expect((await typed(script))?.success).toBe(true)
      return event
    }
    expect(await opened(`Open-SftpShell ${q(`${web}\\var\\log`)}`)).toMatchObject({ command: "ssh -t web01 'cd ''/var/log'' && exec $SHELL -l'", title: 'ssh web01' })
    // A file: its folder. The host itself: where the server puts the user.
    await list(web)
    expect((await opened(`Open-SftpShell ${q(`${web}\\var\\log\\a.log`)}`)).command).toContain("cd ''/var/log''")
    expect((await opened(`Open-SftpShell ${web}`)).command).toBe('ssh web01')
    // Hosts that ssh does not know get user and port; nothing connects to them.
    await typed('Add-SftpHost someone@example.test:2222 | Out-Null')
    expect((await opened("Open-SftpShell 'SFTP:\\someone@example.test#2222\\srv'")).command).toBe("ssh -t -p 2222 someone@example.test 'cd ''/srv'' && exec $SHELL -l'")
    await typed('Remove-SftpHost someone@example.test:2222')
    // What ssh gets as arguments from that text.
    server.dir("/it's a $dir")
    const { command } = await opened(`Open-SftpShell ${q(`${web}\\it's a $dir`)}`)
    expect(await evaluate(`& { function ssh { $args -join '|' }; ${command} }`)).toBe("-t|web01|cd '/it'\\''s a $dir' && exec $SHELL -l")
    // The menu entry.
    const none = { dir: root, provider: 'FileSystem', selected: [], cursor: null }
    const script = await evaluate("($__pcKeys.menu | Where-Object { $_.title -eq 'Open SSH terminal' }).script")
    s.setSelection({ dir: web, provider: 'SFTP', selected: [], cursor: `${web}\\var` }, none)
    try {
      expect((await opened(`& { ${script} }`)).command).toContain("cd ''/var''")
    } finally {
      s.setSelection(none, none)
    }
    expect(await evaluate('try { Open-SftpShell C:\\ -ErrorAction Stop } catch { "$_" }')).toContain('Not a host or folder of the SFTP: drive')
    expect(await evaluate(`$p = $env:PATH; $env:PATH = ''; try { Open-SftpShell ${web} -ErrorAction Stop } catch { "$_" } finally { $env:PATH = $p }`))
      .toContain('Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0')
  }, 60000)

  describe('edits a file', () => {
    const file = `${web}\\e\\conf.txt`
    const text = (): string => server.nodes.get('/e/conf.txt')!.data.toString()
    const edited = (): Promise<string> => evaluate('$global:edited')
    const saved = (): Promise<Extract<BridgeEvent, { t: 'saved' }>> => waitFor(s, 'saved', 20000)

    /** Runs what leads to one overwrite question and answers it. */
    async function asked(answer: 'overwrite' | 'skip', act: () => void): Promise<Extract<BridgeEvent, { t: 'overwrite' }>> {
      const question = waitFor(s, 'overwrite', 20000)
      act()
      const e = await question
      await s.request('overwrite', { ask: e.ask, answer })
      return e
    }

    beforeAll(() => void server.dir('/e').file('/e/conf.txt', 'one', 0o600))

    it('removes the copies of ended sessions, except unsent changes', async () => {
      await expect.poll(() => readdirSync(edits()).filter((f) => f.startsWith('999999999-')).sort(), { timeout: 10000 }).toEqual(['999999999-unsent', '999999999-unsent.state'])
    }, 20000)

    it('sends each save back, however the editor writes it', async () => {
      expect((await typed(`Edit-PcItem ${q(file)}`))?.success).toBe(true)
      const local = await edited()
      expect(local.startsWith(edits())).toBe(true)
      expect(readFileSync(local, 'utf8')).toBe('one')
      let event = saved()
      writeFileSync(local, 'two')
      expect(await event).toEqual({ t: 'saved', path: file, error: null })
      expect(text()).toBe('two')
      expect(server.nodes.get('/e/conf.txt')!.mode).toBe(0o600)
      // By renaming a new file over the old one, as vim does.
      event = saved()
      writeFileSync(`${local}~`, 'three')
      renameSync(`${local}~`, local)
      expect((await event).error).toBe(null)
      expect(text()).toBe('three')
      expect([...server.nodes.keys()].filter((p) => p.startsWith('/e/'))).toEqual(['/e/conf.txt'])
      // Opened again: the same copy, with the server's newer text.
      server.file('/e/conf.txt', 'from the server', 0o600)
      expect((await typed(`Edit-PcItem ${q(file)}`))?.success).toBe(true)
      expect(await edited()).toBe(local)
      expect(readFileSync(local, 'utf8')).toBe('from the server')
    }, 60000)

    it('asks when the file changed on the server', async () => {
      const local = await edited()
      server.file('/e/conf.txt', 'theirs', 0o600)
      let event = saved()
      expect(await asked('skip', () => writeFileSync(local, 'mine'))).toMatchObject({ target: file, src: { size: 4 }, dst: { size: 6 } })
      expect((await event).error).toContain(local)
      expect(text()).toBe('theirs')
      expect(readFileSync(local, 'utf8')).toBe('mine')
      event = saved()
      await asked('overwrite', () => writeFileSync(local, 'mine again'))
      expect((await event).error).toBe(null)
      expect(text()).toBe('mine again')
    }, 60000)

    it('keeps a save that could not be sent, and sends it later', async () => {
      const local = await edited()
      server.denied.add('/e')
      let event = saved()
      try {
        writeFileSync(local, 'kept')
        expect((await event).error).toMatch(/denied access.*Your version is /)
      } finally {
        server.denied.delete('/e')
      }
      expect(text()).toBe('mine again')
      event = saved()
      expect((await typed(`Edit-PcItem ${q(file)}`))?.success).toBe(true)
      expect((await event).error).toBe(null)
      expect(text()).toBe('kept')
    }, 60000)

    it('-Wait sends the last save and removes the copy when the editor ends', async () => {
      server.file('/e/wait.txt', 'before')
      const editor = '$global:edited = {path}; Set-Content -LiteralPath {path} -Value after -NoNewline'
      expect((await typed(`Edit-PcItem ${web}\\e\\wait.txt -Editor ${q(editor)} -Wait`))?.success).toBe(true)
      expect(server.nodes.get('/e/wait.txt')!.data.toString()).toBe('after')
      expect(existsSync(dirname(await edited()))).toBe(false)
    }, 60000)

    it('says what it cannot edit', async () => {
      const error = (path: string): Promise<string> => evaluate(`try { Edit-PcItem ${q(path)} -ErrorAction Stop } catch { "$_" }`)
      expect(await error(`${web}\\e`)).toContain('is a folder')
      expect(await error(`${web}\\e\\none`)).toContain('There is no file')
      expect(await error('HKCU:\\Software')).toContain('Registry')
    }, 30000)
  })

  it('shows the format view', async () => {
    const l = await s.request('list', { path: web, format: true })
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Mode', 'LastWriteTime', 'Length', 'Kind', 'Name', 'Details'])
    expect(l.items.find((i) => i.n === 'log')!.f?.at(-1)).toBe('-> /var/log')
  }, 30000)
})
