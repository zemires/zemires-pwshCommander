import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import * as pty from 'node-pty'
import type { BridgeEvent, BridgeOp, BridgeOps, BridgeReply, PanelSnapshot } from '../shared/protocol'

export interface SessionOptions {
  /** Folder holding init.ps1 and PwshCommander.Bridge.dll */
  bridgeDir: string
  cwd: string
  cols: number
  rows: number
  shell?: string
  /** The user's keys.ps1, loaded after the default one next to the bridge folder. Default: none. */
  keysPath?: string
  /** Where an old full copy of the default keys.ps1 was moved: the terminal says so once. */
  keysMigrated?: string
  /** App version, shown in the terminal's first line. */
  appVersion?: string
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
}

/**
 * One hosted pwsh: a ConPTY running pwsh.exe (the terminal the user sees) plus a named-pipe
 * server the bridge module inside that pwsh connects back to.
 *
 * Events: 'data' (string, terminal output), 'event' (BridgeEvent), 'ready', 'exit' (code).
 */
export class PwshSession extends EventEmitter {
  private term: pty.IPty | null = null
  private server: Server | null = null
  private socket: Socket | null = null
  private pending = new Map<string, Pending>()
  private outbox: string[] = []
  private buffer = ''
  private seq = 0
  readonly pipeName = `pwshcmd-${process.pid}-${randomUUID().slice(0, 8)}`
  ready = false

  constructor(private readonly opts: SessionOptions) {
    super()
  }

  async start(): Promise<void> {
    await this.listen()
    const init = join(this.opts.bridgeDir, 'init.ps1').replace(/'/g, "''")
    this.term = pty.spawn(
      this.opts.shell ?? 'pwsh.exe',
      ['-NoLogo', '-NoExit', '-Command', `. '${init}'`],
      {
        name: 'xterm-256color',
        cols: this.opts.cols,
        rows: this.opts.rows,
        cwd: this.opts.cwd,
        env: {
          ...process.env,
          PWSHCMD_PIPE: this.pipeName,
          PWSHCMD_KEYS: this.opts.keysPath ?? '',
          PWSHCMD_KEYS_MIGRATED: this.opts.keysMigrated ?? '',
          PWSHCMD_VERSION: this.opts.appVersion ?? '',
          TERM_PROGRAM: 'pwshCommander',
        } as Record<string, string>,
        useConptyDll: true,
      },
    )
    this.term.onData((d) => this.emit('data', d))
    this.term.onExit(({ exitCode }) => {
      this.emit('event', { t: 'exit', code: exitCode } satisfies BridgeEvent)
      this.emit('exit', exitCode)
      this.dispose()
    })
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((socket) => {
        if (this.socket) {
          socket.destroy() // only the one bridge we started may connect
          return
        }
        this.socket = socket
        socket.setEncoding('utf8')
        socket.on('data', (chunk: string) => this.onSocketData(chunk))
        socket.on('close', () => {
          this.socket = null
          this.ready = false
        })
        for (const line of this.outbox) socket.write(line)
        this.outbox = []
      })
      this.server.once('error', reject)
      this.server.listen(`\\\\.\\pipe\\${this.pipeName}`, () => resolve())
    })
  }

  private onSocketData(chunk: string): void {
    this.buffer += chunk
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      let msg: BridgeReply | BridgeEvent
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.t === 'res') {
        const p = this.pending.get(msg.id)
        if (!p) continue
        this.pending.delete(msg.id)
        if (msg.ok) p.resolve(msg.data)
        else p.reject(new Error(msg.error ?? 'bridge error'))
      } else {
        if (msg.t === 'hello') {
          this.ready = true
          this.emit('ready', msg)
        }
        this.emit('event', msg)
      }
    }
  }

  private send(obj: unknown): void {
    const line = JSON.stringify(obj) + '\n'
    if (this.socket) this.socket.write(line)
    else this.outbox.push(line)
  }

  request<K extends BridgeOp>(op: K, args: BridgeOps[K]['args']): Promise<BridgeOps[K]['reply']> {
    const id = String(++this.seq)
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.send({ t: 'req', id, op, ...args })
    })
  }

  setSelection(active: PanelSnapshot, other: PanelSnapshot): void {
    this.send({ t: 'sel', active, other })
  }

  write(data: string): void {
    this.term?.write(data)
  }

  resize(cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.term?.resize(cols, rows)
  }

  /** The pwsh process (ConPTY's client). */
  get pid(): number | undefined {
    return this.term?.pid
  }

  dispose(): void {
    for (const p of this.pending.values()) p.reject(new Error('session closed'))
    this.pending.clear()
    this.socket?.destroy()
    this.server?.close()
    try {
      this.term?.kill()
    } catch {
      /* already gone */
    }
    this.term = null
  }
}
