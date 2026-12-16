// window.pc for the Tauri prototype (docs/design/plans/2026-12-16-tauri-prototype.md).
// Members are ported task by task into `ported`; every other member is a stub that warns once.
import { Channel, invoke } from '@tauri-apps/api/core'
import { mergeConfig } from '@shared/config'
import { parseLastPaths, type LastPaths, type PcApi } from '@shared/ipc'
import { buildUserKeys, isOldFullCopy } from '@shared/keysfile'
// Pure: it imports only src/shared. One set of rules for what a renderer may write into config.json.
import { configPatch } from '../../../main/ipcGuard'
import type { BridgeEvent, PanelSnapshot } from '@shared/protocol'

/** Tauri's IPC, injectable for tests. A channel is passed to a command as an argument. */
export interface Transport {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>
  channel<T>(onmessage: (message: T) => void): unknown
}

export const tauriTransport: Transport = {
  invoke: (cmd, args) => invoke(cmd, args),
  channel: (onmessage) => {
    const c = new Channel<never>()
    c.onmessage = onmessage
    return c
  },
}

/** Members that return nothing: their stub only warns (a rejected promise would be unhandled). */
const VOID_MEMBERS = new Set<string>([
  'activateSession',
  'ptyWrite',
  'ptyResize',
  'setSelection',
  'startDrag',
  'dropEnd',
  'agentCancel',
  'agentReset',
  'agentToolResult',
  'agentSetCaps',
  'agentGithubCancel',
])

const warned = new Set<string>()

function notPorted(name: string): void {
  if (warned.has(name)) return
  warned.add(name)
  console.warn(`tauri: ${name} not ported`)
}

/** The stand-in for a member not ported yet. */
export function stubMember(name: string): (...args: unknown[]) => unknown {
  // onUpdate, onAgent: subscribe to nothing.
  if (/^on[A-Z]/.test(name)) return () => () => {}
  if (name === 'pathForFile') return () => ''
  if (VOID_MEMBERS.has(name)) return () => notPorted(name)
  return () => {
    notPorted(name)
    return Promise.reject(new Error(`tauri: ${name} not ported`))
  }
}

/**
 * Sends one call at a time. Each invoke is a request of its own, and WebView2 does not promise to deliver
 * them in order (Electron's ipcRenderer.send does), so what arrives while one is in flight is merged into
 * the next call: appended for terminal input, replaced for selection snapshots.
 */
function serial<T>(send: (value: T) => Promise<unknown>, merge: (queued: T, next: T) => T): (value: T) => void {
  let busy = false
  let queued: { value: T } | null = null
  const run = (value: T): void => {
    busy = true
    void send(value)
      .catch((e: unknown) => console.warn('tauri:', e))
      .finally(() => {
        const next = queued
        queued = null
        if (next) run(next.value)
        else busy = false
      })
  }
  return (value) => {
    if (busy) queued = queued ? { value: merge(queued.value, value) } : { value }
    else run(value)
  }
}

export function createTauriApi(t: Transport): PcApi {
  const ptyListeners = new Set<(id: number, data: string) => void>()
  const eventListeners = new Set<(id: number, e: BridgeEvent) => void>()
  const writers = new Map<number, (data: string) => void>()
  const fire = (cmd: string, args: Record<string, unknown>): void => {
    t.invoke(cmd, args).catch((e: unknown) => console.warn(`tauri: ${cmd}:`, e))
  }
  const sendSelection = serial<{ active: PanelSnapshot; other: PanelSnapshot }>(
    (s) => t.invoke('set_selection', s),
    (_, next) => next,
  )

  const sendLastPaths = serial<LastPaths>(
    (value) => t.invoke('save_last_paths', { value }),
    (_, next) => next,
  )
  /**
   * The user's keys.ps1 before a session starts (Electron: ensureKeysFile): created from the template plus
   * legacy config.json keys, or, when it is a full copy of the default, moved aside and replaced.
   */
  const ensureKeys = async (): Promise<void> => {
    try {
      const text = await t.invoke<string | null>('keys_read')
      if (typeof text !== 'string') {
        const raw = await t.invoke<Record<string, unknown>>('config_raw')
        await t.invoke('keys_write', { text: buildUserKeys(raw ?? {}), backup: false })
      } else if (isOldFullCopy(text)) {
        await t.invoke('keys_write', { text: buildUserKeys({}), backup: true })
      }
    } catch (e) {
      console.error('Could not create keys.ps1:', e)
    }
  }

  const ported: Partial<PcApi> = {
    getConfig: async () => mergeConfig(await t.invoke('config_raw')),
    // Filtered here with Electron main's own rules (only DEFAULT_CONFIG keys with the default's type).
    saveConfig: async (patch) => mergeConfig(await t.invoke('save_config_raw', { patch: configPatch(patch) })),
    lastPaths: async () => parseLastPaths((await t.invoke('last_paths_raw')) ?? {}),
    saveLastPaths: (paths) => sendLastPaths(parseLastPaths(paths)),

    start: async (cols, rows) => {
      await ensureKeys()
      return t.invoke('start', {
        cols,
        rows,
        out: t.channel<{ id: number; data: string }>((m) => {
          for (const l of ptyListeners) l(m.id, m.data)
        }),
        events: t.channel<{ id: number; e: BridgeEvent }>((m) => {
          for (const l of eventListeners) l(m.id, m.e)
        }),
      })
    },
    newSession: async (cols, rows, cwd, command) => {
      await ensureKeys()
      return t.invoke('session_new', { cols, rows, cwd, command: command ?? null })
    },
    closeSession: async (id) => {
      writers.delete(id)
      await t.invoke('session_close', { id })
    },
    activateSession: (id) => fire('session_activate', { id }),
    ptyWrite: (id, data) => {
      let w = writers.get(id)
      if (!w) {
        w = serial<string>((d) => t.invoke('pty_write', { id, data: d }), (a, b) => a + b)
        writers.set(id, w)
      }
      w(data)
    },
    ptyResize: (id, cols, rows) => fire('pty_resize', { id, cols, rows }),
    onPtyData: (cb) => {
      ptyListeners.add(cb)
      return () => ptyListeners.delete(cb)
    },
    onEvent: (cb) => {
      eventListeners.add(cb)
      return () => eventListeners.delete(cb)
    },
    request: (op, args) => t.invoke('bridge_request', { op, args }),
    setSelection: (active, other) => sendSelection({ active, other }),
    overwriteAnswer: (id, ask, answer) => t.invoke('overwrite_answer', { id, ask, answer }),
    dialogRequest: (id, op, args) => t.invoke('dialog_request', { id, op, args }),
  }

  return new Proxy(ported, {
    get: (target, name) => (typeof name === 'string' && !(name in target) ? stubMember(name) : Reflect.get(target, name)),
  }) as PcApi
}

/** Sets window.pc; called by main.tsx before the store starts, only inside Tauri. */
export function installTauriApi(): void {
  window.pc = createTauriApi(tauriTransport)
}
