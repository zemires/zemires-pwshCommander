// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// An SSH server with an in-memory file system for the SFTP plugin's integration tests, and an SSH agent on a named
// pipe. Both live in the test's process; the server listens on 127.0.0.1 only. Keys are made for each run.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import ssh2, { type AuthContext, type Connection, type ParsedKey, type SFTPWrapper } from 'ssh2'

const { Server, utils } = ssh2
const { STATUS_CODE } = utils.sftp

export interface TestKey {
  private: string
  /** `type base64`, as in known_hosts and .pub files. */
  public: string
  blob: Buffer
}

export function makeKey(type: 'ed25519' | 'rsa', passphrase?: string): TestKey {
  const lock = passphrase ? { passphrase, cipher: 'aes256-ctr', rounds: 4 } : undefined
  const pair = type === 'rsa' ? utils.generateKeyPairSync('rsa', lock ? { bits: 2048, ...lock } : { bits: 2048 }) : utils.generateKeyPairSync('ed25519', lock)
  const [kind, data] = pair.public.split(' ')
  return { private: pair.private, public: `${kind} ${data}`, blob: Buffer.from(data, 'base64') }
}

function parse(key: string): ParsedKey {
  const k = utils.parseKey(key)
  if (k instanceof Error) throw k
  return Array.isArray(k) ? k[0] : k
}

/** How a user signs in; what is absent is not offered. */
export interface FakeUser {
  key?: Buffer
  password?: string
  /** One keyboard-interactive question. */
  question?: { text: string; echo: boolean; answer: string }
}

interface Node {
  kind: 'dir' | 'file' | 'link' | 'fifo'
  data: Buffer
  mode: number
}

const TYPE_BITS = { dir: 0o040000, file: 0o100000, link: 0o120000, fifo: 0o010000 }
const MTIME = Date.UTC(2026, 0, 2, 3, 4, 5) / 1000

export class FakeSftp {
  readonly users = new Map<string, FakeUser>()
  readonly nodes = new Map<string, Node>([['/', { kind: 'dir', data: Buffer.alloc(0), mode: 0o755 }]])
  /** `user method` of every sign-in attempt that sent something (not the probes). */
  readonly attempts: string[] = []
  /** Where a jump goes: `host:port` → a loopback port. */
  readonly forwards = new Map<string, number>()
  /** Offsets of the reads, with their file. */
  readonly reads: { path: string; offset: number }[] = []
  readonly denied = new Set<string>()
  connections = 0
  port = 0
  private readonly open = new Set<Connection>()
  private readonly server

  constructor(hostKeys: string[]) {
    this.server = new Server({ hostKeys }, (c) => this.serve(c))
  }

  dir(path: string): this {
    this.nodes.set(path, { kind: 'dir', data: Buffer.alloc(0), mode: 0o755 })
    return this
  }

  file(path: string, data: string | Buffer, mode = 0o644): this {
    this.nodes.set(path, { kind: 'file', data: Buffer.from(data), mode })
    return this
  }

  link(path: string, target: string): this {
    this.nodes.set(path, { kind: 'link', data: Buffer.from(target), mode: 0o777 })
    return this
  }

  fifo(path: string): this {
    this.nodes.set(path, { kind: 'fifo', data: Buffer.alloc(0), mode: 0o600 })
    return this
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()))
    this.port = (this.server.address() as AddressInfo).port
    return this
  }

  /** Cuts every open connection, as a network that went away. */
  drop(): void {
    for (const c of this.open) (c as unknown as { _sock: Socket })._sock.destroy()
  }

  async close(): Promise<void> {
    this.drop()
    await new Promise<void>((r) => this.server.close(() => r()))
  }

  private serve(c: Connection): void {
    this.connections++
    this.open.add(c)
    c.on('close', () => this.open.delete(c))
    c.on('error', () => {})
    c.on('authentication', (ctx) => this.authenticate(ctx))
    c.on('ready', () => {
      c.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => this.sftp(acceptSftp()))
      })
      c.on('tcpip', (accept, reject, info) => {
        const port = this.forwards.get(`${info.destIP}:${info.destPort}`)
        if (!port) return void reject()
        const channel = accept()
        const socket = connect(port, '127.0.0.1')
        socket.on('error', () => channel.close())
        channel.on('error', () => socket.destroy())
        channel.pipe(socket).pipe(channel)
      })
    })
  }

  private authenticate(ctx: AuthContext): void {
    const user = this.users.get(ctx.username)
    const methods: ('publickey' | 'password' | 'keyboard-interactive')[] = []
    if (user?.key) methods.push('publickey')
    if (user?.password !== undefined) methods.push('password')
    if (user?.question) methods.push('keyboard-interactive')
    if (ctx.method === 'publickey' && user?.key?.equals(ctx.key.data)) {
      // Without a signature the client only asks whether the key would do.
      if (!ctx.signature) return ctx.accept()
      this.attempts.push(`${ctx.username} publickey`)
      if (parse(`${ctx.key.algo} ${ctx.key.data.toString('base64')}`).verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true) return ctx.accept()
    } else if (ctx.method === 'password' && user?.password !== undefined) {
      this.attempts.push(`${ctx.username} password`)
      if (ctx.password === user.password) return ctx.accept()
    } else if (ctx.method === 'keyboard-interactive' && user?.question) {
      const { text, echo, answer } = user.question
      return void ctx.prompt([{ prompt: text, echo }], (answers) => {
        this.attempts.push(`${ctx.username} keyboard-interactive`)
        if (answers[0] === answer) ctx.accept()
        else ctx.reject(methods)
      })
    }
    ctx.reject(methods)
  }

  /** The path with every link in it followed; null when it leads nowhere. */
  private real(path: string, depth = 0): string | null {
    if (depth > 8) return null
    let at = '/'
    const parts = path.split('/').filter((p) => p && p !== '.')
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '..') {
        at = at.slice(0, at.lastIndexOf('/')) || '/'
        continue
      }
      at = at === '/' ? `/${parts[i]}` : `${at}/${parts[i]}`
      const n = this.nodes.get(at)
      if (!n) return null
      if (n.kind !== 'link') continue
      const target = n.data.toString()
      const base = target.startsWith('/') ? target : `${at.slice(0, at.lastIndexOf('/'))}/${target}`
      return this.real([base, ...parts.slice(i + 1)].join('/'), depth + 1)
    }
    return at
  }

  private attrs(n: Node): { mode: number; uid: number; gid: number; size: number; atime: number; mtime: number } {
    return { mode: TYPE_BITS[n.kind] | n.mode, uid: 1000, gid: 1001, size: n.data.length, atime: MTIME, mtime: MTIME }
  }

  private sftp(s: SFTPWrapper): void {
    const handles = new Map<number, { path: string; entries?: string[] }>()
    let next = 0
    const handle = (h: { path: string; entries?: string[] }): Buffer => {
      const b = Buffer.alloc(4)
      b.writeUInt32BE(++next)
      handles.set(next, h)
      return b
    }
    const of = (b: Buffer): { path: string; entries?: string[] } => handles.get(b.readUInt32BE())!
    const stat = (id: number, path: string | null): void => {
      const n = path === null ? undefined : this.nodes.get(path)
      if (n) s.attrs(id, this.attrs(n))
      else s.status(id, STATUS_CODE.NO_SUCH_FILE)
    }
    s.on('error', () => {})
    s.on('REALPATH', (id, path) => {
      const from = path === '.' || path === '' ? '/home/me' : path
      // As OpenSSH: the last part need not exist.
      const parent = from.slice(0, from.lastIndexOf('/')) || '/'
      const real = this.real(from) ?? (this.real(parent) === null ? null : from)
      if (real === null) s.status(id, STATUS_CODE.NO_SUCH_FILE)
      else s.name(id, [{ filename: real, longname: real, attrs: {} as never }])
    })
    s.on('STAT', (id, path) => stat(id, this.real(path)))
    s.on('LSTAT', (id, path) => {
      const i = path.lastIndexOf('/')
      const parent = this.real(path.slice(0, i) || '/')
      stat(id, parent === null || path === '/' ? parent : `${parent === '/' ? '' : parent}/${path.slice(i + 1)}`)
    })
    s.on('FSTAT', (id, h) => stat(id, of(h).path))
    s.on('READLINK', (id, path) => {
      const n = this.nodes.get(path)
      if (n?.kind !== 'link') return void s.status(id, STATUS_CODE.FAILURE)
      s.name(id, [{ filename: n.data.toString(), longname: '', attrs: {} as never }])
    })
    s.on('OPENDIR', (id, path) => {
      const real = this.real(path)
      if (real === null || this.nodes.get(real)?.kind !== 'dir') return void s.status(id, STATUS_CODE.NO_SUCH_FILE)
      if (this.denied.has(real)) return void s.status(id, STATUS_CODE.PERMISSION_DENIED)
      const prefix = real === '/' ? '/' : `${real}/`
      const names = [...this.nodes.keys()].filter((p) => p !== '/' && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      s.handle(id, handle({ path: real, entries: ['.', '..', ...names.map((p) => p.slice(prefix.length))] }))
    })
    s.on('READDIR', (id, h) => {
      const d = of(h)
      if (!d.entries?.length) return void s.status(id, STATUS_CODE.EOF)
      // A few at a time, so that the client has to come back.
      s.name(id, d.entries.splice(0, 3).map((name) => {
        const n = this.nodes.get(name.startsWith('.') && name.length < 3 ? '/' : `${d.path === '/' ? '' : d.path}/${name}`)!
        return { filename: name, longname: name, attrs: this.attrs(n) }
      }))
    })
    s.on('OPEN', (id, path, flags) => {
      const real = this.real(path)
      if (flags !== utils.sftp.OPEN_MODE.READ) return void s.status(id, STATUS_CODE.PERMISSION_DENIED)
      if (real === null || this.nodes.get(real)?.kind !== 'file') return void s.status(id, STATUS_CODE.NO_SUCH_FILE)
      if (this.denied.has(real)) return void s.status(id, STATUS_CODE.PERMISSION_DENIED)
      s.handle(id, handle({ path: real }))
    })
    s.on('READ', (id, h, offset, length) => {
      const { path } = of(h)
      this.reads.push({ path, offset })
      const data = this.nodes.get(path)!.data.subarray(offset, offset + length)
      if (data.length) s.data(id, data)
      else s.status(id, STATUS_CODE.EOF)
    })
    s.on('CLOSE', (id, h) => {
      handles.delete(h.readUInt32BE())
      s.status(id, STATUS_CODE.OK)
    })
    for (const op of ['WRITE', 'REMOVE', 'RMDIR', 'MKDIR', 'RENAME', 'SETSTAT', 'FSETSTAT', 'SYMLINK'] as const)
      s.on(op as 'REMOVE', (id: number) => s.status(id, STATUS_CODE.PERMISSION_DENIED))
  }
}

/** An SSH agent on a named pipe; `keys` may change while it runs. */
export function startFakeAgent(pipe: string): Promise<{ pipe: string; keys: TestKey[]; signed: number; close: () => void }> {
  const str = (b: Buffer | string): Buffer => {
    const data = Buffer.from(b as string)
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length)
    return Buffer.concat([head, data])
  }
  const agent = { pipe, keys: [] as TestKey[], signed: 0, close: () => void server.close() }
  const answer = (m: Buffer): Buffer => {
    if (m[0] === 11) {
      const count = Buffer.alloc(4)
      count.writeUInt32BE(agent.keys.length)
      return Buffer.concat([Buffer.from([12]), count, ...agent.keys.flatMap((k) => [str(k.blob), str('test')])])
    }
    if (m[0] !== 13) return Buffer.from([5])
    const blobLength = m.readUInt32BE(1)
    const blob = m.subarray(5, 5 + blobLength)
    const data = m.subarray(9 + blobLength, 9 + blobLength + m.readUInt32BE(5 + blobLength))
    const key = agent.keys.find((k) => k.blob.equals(blob))
    if (!key) return Buffer.from([5])
    agent.signed++
    return Buffer.concat([Buffer.from([14]), str(Buffer.concat([str('ssh-ed25519'), str(parse(key.private).sign(data) as Buffer)]))])
  }
  const server = createServer((socket) => {
    let got = Buffer.alloc(0)
    socket.on('error', () => {})
    socket.on('data', (d) => {
      got = Buffer.concat([got, d as Buffer])
      while (got.length >= 4 && got.length >= 4 + got.readUInt32BE()) {
        const length = got.readUInt32BE()
        socket.write(str(answer(got.subarray(4, 4 + length))))
        got = got.subarray(4 + length)
      }
    })
  })
  return new Promise((r) => server.listen(pipe, () => r(agent)))
}
