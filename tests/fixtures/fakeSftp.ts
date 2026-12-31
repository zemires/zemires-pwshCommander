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
  mtime?: number
  /** Where `data` grows. */
  room?: Buffer
}

interface Handle {
  path: string
  entries?: string[]
  /** An open file stays the same one when its name goes. */
  node?: Node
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
  /** What the server says it can do beyond SFTP 3: `posix-rename@openssh.com` and `copy-data` work. */
  readonly extensions = new Set<string>()
  /** Requests that changed something: `RENAME /a /b`. */
  readonly changes: string[] = []
  /** Waits this long before each write is answered. */
  writeDelay = 0
  /** Files open now. */
  openFiles = 0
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
    return { mode: TYPE_BITS[n.kind] | n.mode, uid: 1000, gid: 1001, size: n.data.length, atime: MTIME, mtime: n.mtime ?? MTIME }
  }

  private sftp(s: SFTPWrapper): void {
    if (this.extensions.size) this.announce(s)
    const handles = new Map<number, Handle>()
    let next = 0
    const handle = (h: Handle): Buffer => {
      if (h.node) this.openFiles++
      const b = Buffer.alloc(4)
      b.writeUInt32BE(++next)
      handles.set(next, h)
      return b
    }
    const of = (b: Buffer): Handle => handles.get(b.readUInt32BE())!
    /** The path of an item itself: only the links on the way to it are followed. */
    const own = (path: string): string | null => {
      const i = path.lastIndexOf('/')
      const parent = this.real(path.slice(0, i) || '/')
      return parent === null || path === '/' ? parent : `${parent === '/' ? '' : parent}/${path.slice(i + 1)}`
    }
    const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/'
    const below = (path: string): string[] => [...this.nodes.keys()].filter((p) => p.startsWith(`${path}/`))
    const setAttrs = (n: Node | undefined, a: { mode?: number; mtime?: number }): number => {
      if (!n) return STATUS_CODE.NO_SUCH_FILE
      if (a.mode !== undefined) n.mode = a.mode & 0o7777
      if (a.mtime !== undefined) n.mtime = a.mtime
      return STATUS_CODE.OK
    }
    /** Runs a change; nothing below a denied folder changes. */
    const change = (id: number, what: string, paths: string[], call: (...at: string[]) => number): void => {
      const at = paths.map(own)
      if (at.some((p) => p === null)) return void s.status(id, STATUS_CODE.NO_SUCH_FILE)
      if (at.some((p) => this.denied.has(parentOf(p!)))) return void s.status(id, STATUS_CODE.PERMISSION_DENIED)
      const code = call(...(at as string[]))
      if (code === STATUS_CODE.OK) this.changes.push([what, ...at].join(' '))
      s.status(id, code)
    }
    const rename = (from: string, to: string, replace: boolean): number => {
      const n = this.nodes.get(from)
      if (!n) return STATUS_CODE.NO_SUCH_FILE
      if (this.nodes.has(to) && (!replace || this.nodes.get(to)!.kind === 'dir')) return STATUS_CODE.FAILURE
      for (const p of [from, ...below(from)]) {
        this.nodes.set(to + p.slice(from.length), this.nodes.get(p)!)
        this.nodes.delete(p)
      }
      return STATUS_CODE.OK
    }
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
    s.on('LSTAT', (id, path) => stat(id, own(path)))
    s.on('FSTAT', (id, h) => s.attrs(id, this.attrs(of(h).node!)))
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
      const { READ, CREAT, EXCL, TRUNC } = utils.sftp.OPEN_MODE
      if (flags !== READ) {
        const at = this.real(path) ?? own(path)
        if (at === null) return void s.status(id, STATUS_CODE.NO_SUCH_FILE)
        if (this.denied.has(parentOf(at))) return void s.status(id, STATUS_CODE.PERMISSION_DENIED)
        const there = this.nodes.get(at)
        if (there ? there.kind !== 'file' || flags & EXCL : !(flags & CREAT)) return void s.status(id, STATUS_CODE.FAILURE)
        if (there && !(there.mode & 0o200)) return void s.status(id, STATUS_CODE.PERMISSION_DENIED)
        if (!there) this.file(at, '')
        else if (flags & TRUNC) there.data = Buffer.alloc(0)
        const node = this.nodes.get(at)!
        node.mtime = Math.floor(Date.now() / 1000)
        this.changes.push(`OPEN ${at}`)
        return void s.handle(id, handle({ path: at, node }))
      }
      const real = this.real(path)
      if (real === null || this.nodes.get(real)?.kind !== 'file') return void s.status(id, STATUS_CODE.NO_SUCH_FILE)
      if (this.denied.has(real)) return void s.status(id, STATUS_CODE.PERMISSION_DENIED)
      s.handle(id, handle({ path: real, node: this.nodes.get(real) }))
    })
    s.on('READ', (id, h, offset, length) => {
      const { path, node } = of(h)
      this.reads.push({ path, offset })
      const data = node!.data.subarray(offset, offset + length)
      if (data.length) s.data(id, data)
      else s.status(id, STATUS_CODE.EOF)
    })
    s.on('CLOSE', (id, h) => {
      if (of(h)?.node) this.openFiles--
      handles.delete(h.readUInt32BE())
      s.status(id, STATUS_CODE.OK)
    })
    s.on('WRITE', (id, h, offset, data) => {
      const n = of(h).node!
      const end = offset + data.length
      if (!n.room || n.room.length < end || n.data.buffer !== n.room.buffer) {
        n.room = Buffer.alloc(Math.max(end, 65536, 2 * n.data.length))
        n.data.copy(n.room)
      }
      data.copy(n.room, offset)
      n.data = n.room.subarray(0, Math.max(end, n.data.length))
      if (!this.writeDelay) return void s.status(id, STATUS_CODE.OK)
      setTimeout(() => {
        try {
          s.status(id, STATUS_CODE.OK)
        } catch {
          // The connection is gone.
        }
      }, this.writeDelay)
    })
    s.on('REMOVE', (id, path) =>
      change(id, 'REMOVE', [path], (at) => {
        const n = this.nodes.get(at)
        if (!n) return STATUS_CODE.NO_SUCH_FILE
        if (n.kind === 'dir') return STATUS_CODE.FAILURE
        this.nodes.delete(at)
        return STATUS_CODE.OK
      }))
    s.on('RMDIR', (id, path) =>
      change(id, 'RMDIR', [path], (at) => {
        if (this.nodes.get(at)?.kind !== 'dir') return STATUS_CODE.NO_SUCH_FILE
        if (below(at).length) return STATUS_CODE.FAILURE
        this.nodes.delete(at)
        return STATUS_CODE.OK
      }))
    s.on('MKDIR', (id, path) =>
      change(id, 'MKDIR', [path], (at) => {
        if (this.nodes.has(at)) return STATUS_CODE.FAILURE
        this.dir(at)
        return STATUS_CODE.OK
      }))
    s.on('RENAME', (id, from, to) => change(id, 'RENAME', [from, to], (a, b) => rename(a, b, false)))
    s.on('SETSTAT', (id, path, attrs) => {
      const real = this.real(path)
      s.status(id, setAttrs(real === null ? undefined : this.nodes.get(real), attrs as { mode?: number; mtime?: number }))
    })
    s.on('FSETSTAT', (id, h, attrs) => s.status(id, setAttrs(of(h).node, attrs as { mode?: number; mtime?: number })))
    s.on('SYMLINK', (id) => s.status(id, STATUS_CODE.PERMISSION_DENIED))
    ;(s as unknown as { on: (e: 'EXTENDED', f: (id: number, name: string, data: Buffer) => void) => void }).on('EXTENDED', (id, name, data) => {
      if (!this.extensions.has(name)) return void s.status(id, STATUS_CODE.OP_UNSUPPORTED)
      let at = 0
      const text = (): Buffer => {
        const length = data.readUInt32BE(at)
        at += 4 + length
        return data.subarray(at - length, at)
      }
      const number = (): number => Number(data.readBigUInt64BE((at += 8) - 8))
      if (name !== 'copy-data') return change(id, 'REPLACE', [text().toString(), text().toString()], (a, b) => rename(a, b, true))
      const from = of(text())
      const [offset, length] = [number(), number()]
      const to = of(text())
      const start = number()
      to.node!.data = Buffer.concat([to.node!.data.subarray(0, start), from.node!.data.subarray(offset, offset + length)])
      this.changes.push(`COPY ${from.path} ${to.path}`)
      s.status(id, STATUS_CODE.OK)
    })
  }

  /** ssh2's server names no extensions: they go into its first message, the version. */
  private announce(s: SFTPWrapper): void {
    const wrapper = s as unknown as { _protocol: { channelData: (id: number, data: Buffer) => unknown } }
    const protocol = wrapper._protocol
    const part = (t: string): Buffer => Buffer.concat([Buffer.from([0, 0, 0, t.length]), Buffer.from(t)])
    const body = Buffer.concat([Buffer.from([2, 0, 0, 0, 3]), ...[...this.extensions].flatMap((e) => [part(e), part('1')])])
    wrapper._protocol = new Proxy(protocol, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown
        if (key !== 'channelData') return typeof value === 'function' ? (value.bind(target) as unknown) : value
        return (id: number) => {
          wrapper._protocol = protocol
          const head = Buffer.alloc(4)
          head.writeUInt32BE(body.length)
          return target.channelData(id, Buffer.concat([head, body]))
        }
      },
    })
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
