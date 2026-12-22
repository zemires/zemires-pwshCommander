// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import * as pty from 'node-pty'
import type { BridgeEvent, BridgeOp, BridgeOps, BridgeReply, PanelSnapshot } from '../src/shared/protocol'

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
  /** The user's Markdown describers folder ('' = none). */
  describersPath?: string
  /** The user's plugins folder (%APPDATA%\pwshCommander\plugins). Default: none. */
  pluginsPath?: string
  /** The shipped plugins folder. Default: `plugins` next to the bridge folder. */
  shippedPluginsPath?: string
  /** Plugin names not to load (config.disabledPlugins). */
  disabledPlugins?: string[]
  /** Typed once the bridge said hello (New-PcSession): echoed and in history, like any command. */
  startCommand?: string
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

/** How long a request may take before it fails, in ms. */
export const DEFAULT_REQUEST_TIMEOUT = 30_000

/**
 * Per-op timeouts; null waits for ever. `run` and `cd` go through the main runspace and wait for a user's
 * command to finish; the Windows menu waits for the user's choice and then runs the verb.
 */
export const REQUEST_TIMEOUTS: Partial<Record<BridgeOp, number | null>> = {
  run: null,
  dialogOk: null,
  cd: null,
  shellMenu: null,
  // A Network: listing waits for the first scan (up to 60 s); shares and zips on slow links.
  list: 120_000,
  read: 60_000,
  // The agent's find over large trees (text search reads every file); the capability list starts a runspace.
  find: 120_000,
  // The explain viewer's facts: a content store's file is downloaded first (up to 64 MB).
  describe: 120_000,
  agentCaps: 60_000,
  // The first analyzer run imports PSScriptAnalyzer.
  checkScript: 60_000,
  // A batch of thumbnails: video frames, files on a slow share.
  thumbs: 60_000,
  // The hex view's find stops itself after 10 s.
  findBytes: 15_000,
  // Extracting a big zip entry or decoding a large image.
  media: 300_000,
  // A whole drive.
  dirSize: 30 * 60_000,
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
  /** The connection's hello came from the pwsh we started (its pid); until then nothing is sent. */
  private verified = false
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
          PWSHCMD_PLUGINS: this.opts.pluginsPath ?? '',
          PWSHCMD_SHIPPED_PLUGINS: this.opts.shippedPluginsPath ?? '',
          PWSHCMD_DESCRIBERS: this.opts.describersPath ?? '',
          // Plugin names are letters, digits, '.', '_' and '-' (Plugins.cs), so '|' never occurs in one.
          PWSHCMD_DISABLED_PLUGINS: (this.opts.disabledPlugins ?? []).join('|'),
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
        this.verified = false
        this.buffer = ''
        socket.setEncoding('utf8')
        socket.on('data', (chunk: string) => this.onSocketData(chunk))
        socket.on('error', () => {
          /* 'close' follows */
        })
        socket.on('close', () => {
          if (this.socket !== socket) return
          this.socket = null
          this.ready = false
          this.verified = false
          this.rejectAll('bridge disconnected')
        })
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
      if (!this.verified) {
        // The first message must be the hello of the pwsh we started: anything else on our pipe is dropped.
        if (msg.t !== 'hello' || msg.pid !== this.term?.pid) {
          this.socket?.destroy()
          return
        }
        this.verified = true
        for (const l of this.outbox) this.socket?.write(l)
        this.outbox = []
      }
      if (msg.t === 'res') {
        const p = this.pending.get(msg.id)
        if (!p) continue
        this.settle(msg.id)
        if (msg.ok) p.resolve(msg.data)
        else p.reject(new Error(msg.error ?? 'bridge error'))
      } else {
        if (msg.t === 'hello') {
          const first = !this.ready
          this.ready = true
          this.emit('ready', msg)
          // Queued in the main lane: it runs at the first prompt, after the profile and the plugins.
          if (first && this.opts.startCommand) void this.request('run', { kind: 'typed', script: this.opts.startCommand }).catch(() => undefined)
        }
        this.emit('event', msg)
      }
    }
  }

  private send(obj: unknown): void {
    const line = JSON.stringify(obj) + '\n'
    if (this.socket && this.verified) this.socket.write(line)
    else this.outbox.push(line)
  }

  /**
   * Sends a request and waits for its reply. It fails when the bridge reports an error, when the op's
   * timeout (`REQUEST_TIMEOUTS`) passes, or when the connection closes.
   */
  request<K extends BridgeOp>(
    op: K,
    args: BridgeOps[K]['args'],
    timeout: number | null = REQUEST_TIMEOUTS[op] === undefined ? DEFAULT_REQUEST_TIMEOUT : REQUEST_TIMEOUTS[op],
  ): Promise<BridgeOps[K]['reply']> {
    const id = String(++this.seq)
    return new Promise((resolve, reject) => {
      const p: Pending = { resolve: resolve as (v: unknown) => void, reject }
      if (timeout !== null) {
        p.timer = setTimeout(() => {
          if (this.pending.get(id) !== p) return
          this.pending.delete(id)
          reject(new Error(`${op}: no answer from pwsh within ${Math.round(timeout / 1000)} s`))
        }, timeout)
      }
      this.pending.set(id, p)
      this.send({ t: 'req', id, op, ...args })
    })
  }

  /** Removes a pending request and its timer. */
  private settle(id: string): void {
    const p = this.pending.get(id)
    if (p?.timer) clearTimeout(p.timer)
    this.pending.delete(id)
  }

  private rejectAll(reason: string): void {
    const all = [...this.pending.values()]
    for (const p of all) if (p.timer) clearTimeout(p.timer)
    this.pending.clear()
    for (const p of all) p.reject(new Error(reason))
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
    this.rejectAll('session closed')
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
