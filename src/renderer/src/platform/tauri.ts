// window.pc for the Tauri prototype (docs/design/plans/2026-12-16-tauri-prototype.md).
// Members are ported task by task into `ported`; every other member is a stub that warns once.
import { Channel, invoke } from '@tauri-apps/api/core'
import { createTauriAgent } from './agent'
import { createPathLookup, refuseStrayDrops, type WebviewMessaging } from './dropPaths'
import { DEFAULT_CONFIG, mergeConfig } from '@shared/config'
import { parseLastPaths, type LastPaths, type PcApi, type ViewerContent } from '@shared/ipc'
import { buildUserKeys, isOldFullCopy } from '@shared/keysfile'
// Pure: it imports only src/shared. One set of rules for what a renderer may write into config.json.
import { configPatch } from '../../../main/ipcGuard'
import type { BridgeEvent, PanelSnapshot } from '@shared/protocol'
import type { UpdateState } from '@shared/update'
import { loadViewer, type ViewerRequest } from '@shared/viewer'

/** Tauri's IPC, injectable for tests. A channel is passed to a command as an argument. */
export interface Transport {
  /** Bytes go as the raw request body (no JSON number array), with their arguments in `headers`. */
  invoke<T>(cmd: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>): Promise<T>
  channel<T>(onmessage: (message: T) => void): unknown
}

export const tauriTransport: Transport = {
  invoke: (cmd, args, headers) => invoke(cmd, args, headers ? { headers } : undefined),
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

/**
 * Clipboard text through Rust: WebView2 refuses navigator.clipboard.readText to the page, and the renderer
 * calls navigator.clipboard directly (Terminal.tsx, store). installTauriApi puts these in its place.
 */
export function tauriClipboard(t: Transport): Pick<Clipboard, 'readText' | 'writeText'> {
  return {
    readText: () => t.invoke<string>('clipboard_read_text', {}),
    writeText: async (text) => {
      await t.invoke('clipboard_write_text', { text })
    },
  }
}

export function createTauriApi(
  t: Transport,
  nav: { userAgent: string } = globalThis.navigator ?? { userAgent: '' },
  agent: Partial<PcApi> = createTauriAgent(t),
): PcApi {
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

  let updateListeners: Set<(s: UpdateState) => void> | undefined
  const ported: Partial<PcApi> = {
    // Virtual files WebView2 gave no path (src-tauri/src/drop_files.rs): chunks as raw bytes.
    dropStart: () => t.invoke<number>('drop_start'),
    dropWrite: (id, index, name, data) =>
      t.invoke<string>('drop_write', data, { 'x-drop-id': String(id), 'x-drop-index': String(index), 'x-drop-name': encodeURIComponent(name) }),
    dropEnd: (id) => void t.invoke('drop_end', { id }).catch(() => {}),
    // Updates (src-tauri/src/updater.rs): the same UpdateState as Electron's updater.
    updateState: () => t.invoke<UpdateState>('update_state'),
    checkUpdate: () => t.invoke<UpdateState>('update_check'),
    downloadUpdate: () => t.invoke<void>('update_download'),
    installUpdate: () => t.invoke<void>('update_install'),
    onUpdate: (cb) => {
      // One channel for the page; listeners come and go in it.
      if (!updateListeners) {
        updateListeners = new Set()
        const listeners = updateListeners
        void t
          .invoke('update_subscribe', { events: t.channel<UpdateState>((s) => listeners.forEach((l) => l(s))) })
          .catch((err: unknown) => console.warn('tauri: update events:', err))
      }
      updateListeners.add(cb)
      return () => updateListeners?.delete(cb)
    },
    // The agent (platform/agent.ts): Electron's AgentService in the page, keys and network in Rust.
    ...agent,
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

    // Windows integration (Task 6): plugins called from Rust, arguments checked there.
    icons: (items) => t.invoke('icons', { items }),
    shellMenu: (paths, x, y, extended, verb) => t.invoke('shell_menu', { paths, x, y, extended: extended ?? null, verb: verb ?? null }),
    startDrag: (paths) => fire('start_drag', { paths }),
    browsePath: (folder, start) => t.invoke('browse_path', { folder: folder === true, start }),
    openUrl: (url) => t.invoke('open_url', { url }),
    // F3 viewers in windows of their own (src-tauri/src/viewer.rs). A viewer window may only ask for its
    // content and read its own file again (`read`/`media` of that path); the new content is built here, with
    // the same loadViewer Electron main uses.
    openViewerWindow: (content) => t.invoke('viewer_open', { content }),
    viewerContent: () => t.invoke<ViewerContent>('viewer_content'),
    viewerReload: async () => {
      const c = await t.invoke<ViewerContent>('viewer_content')
      if (!c.provider) throw new Error('This view cannot be read again')
      const request: ViewerRequest = (op, args) => t.invoke('viewer_request', { op, args })
      const { head, media } = await loadViewer(request, c.title, c.provider, c.media?.size ?? 0, c.content === true)
      if (head?.binary) throw new Error('The file is binary now')
      return { ...c, head, media }
    },
    openNotices: (which) => t.invoke('open_notices', { which }),
    openConfig: () => t.invoke('open_user_path', { kind: 'config', defaultText: JSON.stringify(DEFAULT_CONFIG, null, 2) }),
    openKeys: async () => {
      await ensureKeys()
      await t.invoke('open_user_path', { kind: 'keys' })
    },
    openPlugins: () => t.invoke('open_user_path', { kind: 'plugins' }),
    // AppInfo has Electron's fields; the About dialog shows them as they are.
    about: async () => {
      const a = await t.invoke<{ version: string; tauri: string }>('about')
      const chrome = /Chrome\/([\d.]+)/.exec(nav.userAgent)?.[1]
      return { version: a.version, electron: `none (Tauri ${a.tauri})`, chrome: chrome ? `${chrome} (WebView2)` : 'WebView2', node: 'none' }
    },
  }

  return new Proxy(ported, {
    get: (target, name) => (typeof name === 'string' && !(name in target) ? stubMember(name) : Reflect.get(target, name)),
  }) as PcApi
}

/**
 * Keeps the native window title equal to document.title, as Electron's BrowserWindow does (the taskbar,
 * Alt+Tab). App.tsx sets document.title; only the latest title is sent.
 */
export function followTitle(t: Transport, doc: Pick<Document, 'title' | 'head'>, observe = (cb: () => void) => new MutationObserver(cb).observe(doc.head, { subtree: true, childList: true, characterData: true })): void {
  const send = serial<string>(
    (title) => t.invoke('set_title', { title }),
    (_, next) => next,
  )
  let last = ''
  const check = (): void => {
    if (doc.title === last) return
    last = doc.title
    send(last)
  }
  observe(check)
  check()
}

/** Sets window.pc; called by main.tsx before the store starts, only inside Tauri. */
export function installTauriApi(): void {
  const api = createTauriApi(tauriTransport)
  // Drops are WebView2's own (platform/dropPaths.ts); Rust gives the dropped files' paths.
  const webview = (window as { chrome?: { webview?: WebviewMessaging } }).chrome?.webview
  api.pathsForFiles = createPathLookup(webview)
  refuseStrayDrops(window)
  followTitle(tauriTransport, document)
  // A viewer window (main.tsx, #viewer) closes itself with window.close(), which WebView2 ignores for a
  // window it did not open from script: Rust closes it.
  if (location.hash === '#viewer') window.close = () => void tauriTransport.invoke('viewer_close').catch(() => {})
  window.pc = api
  // Own properties on the instance shadow Clipboard.prototype's, so navigator.clipboard.* goes through Rust.
  const clip = tauriClipboard(tauriTransport)
  for (const name of ['readText', 'writeText'] as const) {
    Object.defineProperty(navigator.clipboard, name, { value: clip[name], configurable: true })
  }
}
