// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// macOS spike: one pwsh in a pseudo terminal with the portable bridge, a socket, and xterm.js as the terminal (the
// emulator the app uses, without a page). What src-tauri would do on macOS, as small as possible.
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as pty from 'node-pty'
import type { Terminal as XTerm } from '@xterm/xterm'

const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/xterm') as typeof import('@xterm/xterm')
const windows = process.platform === 'win32'

/**
 * The wake keys, in the order run.ts tries them. The first are a single byte without ESC on purpose: a wake can reach
 * pwsh while .NET waits for the terminal's answer to a cursor query (ESC [ row ; col R). It takes the first ESC [ … ;
 * as the answer, so an escape sequence such as F20's is lost and gives a wrong cursor position; other bytes it keeps
 * for the next key read, one by one (ConsolePal.Unix.cs, TryGetCursorPosition).
 *   - 0xFF is no UTF-8, so .NET reads U+FFFD, which no keyboard types.
 *   - 0x1E (Ctrl+^) arrives as Ctrl+@, as Ctrl+Space does: a key users have.
 * On Windows (checking the kit only) ConPTY gets the function keys in its win32-input-mode.
 */
const win32Key = (vk: number): string => `\x1b[${vk};0;0;1;26;1_\x1b[${vk};0;0;0;26;1_`
export const WAKES: { key: string; bytes: Buffer }[] = windows
  ? [{ key: 'F20', bytes: Buffer.from(win32Key(0x83)) }, { key: 'F12', bytes: Buffer.from(win32Key(0x7b)) }]
  : [
      { key: 'byte FF (U+FFFD)', bytes: Buffer.from([0xff]) },
      { key: 'byte 1E (Ctrl+@)', bytes: Buffer.from([0x1e]) },
      { key: 'Ctrl+Alt+Shift+F20', bytes: Buffer.from('\x1b[34;8~') },
      { key: 'Ctrl+Alt+Shift+F12', bytes: Buffer.from('\x1b[24;8~') },
    ]
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export interface Msg {
  t: string
  [k: string]: unknown
}

export interface Options {
  bridgeDir: string
  cwd: string
  pwsh: string
  /** Before the other arguments, e.g. -Login. */
  args?: string[]
  /** How long the terminal's answers take to reach pwsh (the way through the page), in ms; null: never answered. */
  answerDelay?: number | null
}

export class SpikeSession {
  readonly events: Msg[] = []
  readonly term: XTerm = new Terminal({ cols: 160, rows: 30, allowProposedApi: true })
  /** Questions of the terminal: cursor positions (CPR) and others. */
  cursorQueries = 0
  wakes = 0
  wake = WAKES[0]
  /** Wakes not written, because a command had started. */
  wakesDropped = 0
  raw = ''
  answerDelay: number | null
  exited: number | null = null
  private atPrompt = false
  private child: pty.IPty | null = null
  private server: Server | null = null
  private socket: Socket | null = null
  private buffer = ''
  private seq = 0
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private readonly socketDir = windows ? '' : mkdtempSync(join(tmpdir(), 'pc-'))

  private readonly opts: Options

  constructor(opts: Options) {
    this.opts = opts
    this.answerDelay = opts.answerDelay === undefined ? 0 : opts.answerDelay
    this.term.onData((d) => {
      // eslint-disable-next-line no-control-regex -- a cursor position report starts with ESC
      if (/^\x1b\[\d+;\d+R$/.test(d)) this.cursorQueries++
      if (this.answerDelay === null) return
      if (this.answerDelay === 0) this.child?.write(d)
      else setTimeout(() => this.child?.write(d), this.answerDelay)
    })
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  async start(): Promise<void> {
    const name = `pwshcmd-${randomUUID().slice(0, 8)}`
    // A rooted name is used by .NET as the socket's path. mkdtemp makes the folder readable by the user only.
    const address = windows ? name : join(this.socketDir, 's')
    await new Promise<void>((resolve, reject) => {
      this.server = createServer((s) => this.accept(s))
      this.server.once('error', reject)
      this.server.listen(windows ? `\\\\.\\pipe\\${name}` : address, resolve)
    })
    if (!windows) allowSpawnHelper()
    const init = join(this.opts.bridgeDir, 'init.ps1').replace(/'/g, "''")
    this.child = pty.spawn(this.opts.pwsh, [...(this.opts.args ?? []), '-NoLogo', '-NoProfile', '-NoExit', '-Command', `. '${init}'`], {
      name: 'xterm-256color',
      cols: this.term.cols,
      rows: this.term.rows,
      cwd: this.opts.cwd,
      env: { ...process.env, PWSHCMD_PIPE: address, PWSHCMD_KEYS: '', PWSHCMD_PLUGINS: '', PWSHCMD_SHIPPED_PLUGINS: '', PWSHCMD_DESCRIBERS: '', PWSHCMD_DISABLED_PLUGINS: '' } as Record<string, string>,
      ...(windows ? { useConptyDll: true } : {}),
    })
    this.child.onData((d) => {
      this.raw += d
      this.term.write(d)
    })
    this.child.onExit(({ exitCode }) => {
      this.exited = exitCode
      this.rejectAll(`pwsh ended with code ${exitCode}`)
    })
  }

  private accept(s: Socket): void {
    if (this.socket) return void s.destroy()
    this.socket = s
    s.setEncoding('utf8')
    s.on('error', () => undefined)
    s.on('close', () => this.rejectAll('bridge disconnected'))
    s.on('data', (chunk: string) => {
      this.buffer += chunk
      let nl: number
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl)
        this.buffer = this.buffer.slice(nl + 1)
        if (line) this.onMessage(JSON.parse(line) as Msg)
      }
    })
  }

  private onMessage(m: Msg): void {
    if (m.t === 'res') {
      const p = this.pending.get(m.id as string)
      this.pending.delete(m.id as string)
      if (m.ok) p?.resolve(m.data)
      else p?.reject(new Error(String(m.error ?? 'bridge error')))
      return
    }
    if (m.t === 'wake') {
      // The prompt, busy and wake messages come in order, so this state is the bridge's when it asked. Dropping a wake
      // is safe: EnterReadLine asks again while requests wait.
      if (this.atPrompt) {
        this.wakes++
        this.child?.write(this.wake.bytes)
      } else this.wakesDropped++
      return
    }
    if (m.t === 'prompt') this.atPrompt = true
    if (m.t === 'busy') this.atPrompt = false
    this.events.push(m)
  }

  private rejectAll(reason: string): void {
    for (const p of this.pending.values()) p.reject(new Error(reason))
    this.pending.clear()
  }

  request<T = unknown>(op: string, args: Record<string, unknown> = {}, timeout = 15_000): Promise<T> {
    const id = String(++this.seq)
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${op}: no answer within ${timeout} ms`))
      }, timeout)
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v as T)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      })
      this.socket?.write(JSON.stringify({ t: 'req', id, op, ...args }) + '\n')
    })
  }

  write(d: string | Buffer): void {
    this.child?.write(d)
  }

  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows)
    this.child?.resize(cols, rows)
  }

  /** The next event of a kind after `from` (an index into `events`). */
  async event(t: string, from = 0, timeout = 15_000): Promise<Msg> {
    return until(() => this.events.slice(from).find((e) => e.t === t), timeout, `no '${t}' event`)
  }

  /** What the terminal shows, without empty lines at the end. */
  screen(): string {
    const b = this.term.buffer.active
    const lines = Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) ?? '')
    return lines.join('\n').trimEnd()
  }

  dispose(): void {
    this.rejectAll('session closed')
    this.socket?.destroy()
    this.server?.close()
    try {
      this.child?.kill()
    } catch {
      /* already gone */
    }
    if (this.socketDir) rmSync(this.socketDir, { recursive: true, force: true })
  }
}

export async function until<T>(get: () => T | undefined | false | null, timeout: number, what: string): Promise<T> {
  const end = performance.now() + timeout
  for (;;) {
    const v = get()
    if (v) return v
    if (performance.now() > end) throw new Error(`${what} within ${timeout} ms`)
    await sleep(2)
  }
}

/** node-pty's macOS helper may arrive from the package store without its execute bit ("posix_spawnp failed"). */
function allowSpawnHelper(): void {
  const helper = join(dirname(require.resolve('node-pty/package.json')), 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')
  if (existsSync(helper)) chmodSync(helper, 0o755)
}
