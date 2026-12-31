// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it, vi } from 'vitest'
import { AGENT_DOCKS, AGENT_LIMITS, PROVIDER_DEFAULTS } from '@shared/agent'
import { COLUMN_LIMITS } from '@shared/columns'
import { APP_THEMES, DEFAULT_CONFIG, LOG_LEVELS, SELECTION_COLORS, SYNTAX_THEMES, TOOLBAR_STYLES } from '@shared/config'
import { USAGES } from '@shared/licence'
import type { PanelSnapshot } from '@shared/protocol'
import { buildUserKeys, isOldFullCopy, USER_KEYS_TEMPLATE } from '@shared/keysfile'
import configDefaults from '../../../../src-tauri/config-defaults.json'
import { createTauriApi, followTitle, tauriClipboard, tauriTransport, type Transport } from './tauri'

const OLD_COPY = "# pwshCommander keys, copied from the app's default on first start\nSet-PcKey F5 copy\n"

/** A fake Tauri: records invokes, answers with `reply`, and lets the test post to the channels. */
function fakeTransport(reply: (cmd: string, args: Record<string, unknown>) => unknown = () => undefined) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = []
  const channels: ((m: unknown) => void)[] = []
  const gates: (() => void)[] = []
  let gated = false
  const t: Transport = {
    invoke: async (cmd, raw = {}, headers) => {
      // Raw bytes are recorded with their headers.
      const args = raw instanceof Uint8Array ? { body: raw, headers } : raw
      calls.push({ cmd, args })
      if (gated) await new Promise<void>((r) => gates.push(r))
      return reply(cmd, args) as never
    },
    channel: (onmessage) => {
      channels.push(onmessage as (m: unknown) => void)
      return { id: channels.length }
    },
  }
  return {
    t,
    calls,
    channels,
    /** Holds every invoke until release(). */
    hold: () => (gated = true),
    release: () => {
      gated = false
      for (const g of gates.splice(0)) g()
    },
  }
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('tauri window.pc', () => {
  it('gives store.init() defaults when the files are missing', async () => {
    const pc = createTauriApi(fakeTransport((cmd) => (cmd === 'config_raw' ? {} : null)).t)
    expect(await pc.getConfig()).toEqual(DEFAULT_CONFIG)
    expect((await pc.lastPaths()).left).toBe('')
  })

  it('reads config.json and session.json through the shared parsers', async () => {
    const f = fakeTransport((cmd) =>
      cmd === 'config_raw' ? { listFontSize: 15, bogus: 1 } : cmd === 'last_paths_raw' ? { left: 'C:\\a', right: 5 } : undefined,
    )
    const pc = createTauriApi(f.t)
    expect((await pc.getConfig()).listFontSize).toBe(15)
    const last = await pc.lastPaths()
    expect([last.left, last.right]).toEqual(['C:\\a', ''])
  })

  it('saves only known config keys with the right type, as configPatch does', async () => {
    const f = fakeTransport((cmd) => (cmd === 'save_config_raw' ? { listFontSize: 14, other: 'kept' } : undefined))
    const pc = createTauriApi(f.t)
    const config = await pc.saveConfig({ fontSize: 'x', listFontSize: 14, bogus: 1 } as never)
    expect(f.calls).toEqual([{ cmd: 'save_config_raw', args: { patch: { listFontSize: 14 } } }])
    expect(config.listFontSize).toBe(14)
  })

  it('saves session.json as parsed', async () => {
    const f = fakeTransport()
    const pc = createTauriApi(f.t)
    pc.saveLastPaths({ left: 'C:\\a', right: 'D:\\', bogus: 1 } as never)
    await flush()
    expect(f.calls[0].cmd).toBe('save_last_paths')
    expect(f.calls[0].args.value).toMatchObject({ left: 'C:\\a', right: 'D:\\' })
    expect('bogus' in (f.calls[0].args.value as object)).toBe(false)
  })

  it('leaves keys.ps1 to Rust: a session starts with one command', async () => {
    const f = fakeTransport((cmd) => (cmd === 'start' ? { home: 'h', configPath: 'c', id: 1 } : cmd === 'session_new' ? 2 : undefined))
    const pc = createTauriApi(f.t)
    await pc.start(80, 24)
    await pc.newSession(80, 24, '')
    expect(f.calls.map((c) => c.cmd)).toEqual(['start', 'session_new'])
  })

  // src-tauri/src/files.rs builds the user's keys.ps1 itself; its test expects this text for the same input.
  it('builds the legacy part of keys.ps1 as files.rs expects it', () => {
    const legacy = {
      keys: { F2: 'rename', 'Ctrl+U': '', F9: 'cmd:hash', F10: 3 },
      commands: [{ name: 'hash', title: 'Ha’sh', script: 'Get-FileHash $selPaths', kind: 'silent', terminal: true }, { name: 'zip', script: 'old' }, { name: 'bad' }],
    }
    expect(buildUserKeys(legacy)).toBe(
      `${USER_KEYS_TEMPLATE}\n# ---------------------------------------------------------------- from config.json\n` +
        "Add-PcCommand 'hash' -Title 'Ha’’sh' -Silent -Terminal {\n    Get-FileHash $selPaths\n}\n" +
        "Set-PcKey 'F2' 'rename'\nRemove-PcKey 'Ctrl+U'\nSet-PcKey 'F9' 'hash'\n",
    )
    expect(isOldFullCopy(OLD_COPY)).toBe(true)
  })

  // src-tauri/src/guard.rs checks config patches against this file, as @shared/configPatch against these.
  it('keeps src-tauri/config-defaults.json equal to the config defaults and choices', () => {
    expect(configDefaults).toEqual({
      defaults: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
      choices: { agentDock: AGENT_DOCKS, toolbarStyle: TOOLBAR_STYLES, appTheme: APP_THEMES, syntaxTheme: SYNTAX_THEMES, selectionColor: SELECTION_COLORS, usage: USAGES, logLevel: LOG_LEVELS },
      providerKinds: Object.keys(PROVIDER_DEFAULTS),
      columnLimits: COLUMN_LIMITS,
      agentLimits: { maxSteps: AGENT_LIMITS.maxSteps, temperature: AGENT_LIMITS.temperature, explainMaxBytes: AGENT_LIMITS.explainMaxBytes, explainMaxCalls: AGENT_LIMITS.explainMaxCalls, explainMaxFiles: AGENT_LIMITS.explainMaxFiles, contextLength: AGENT_LIMITS.contextLength },
    })
  })

  it('reloads a viewer window through its own requests only', async () => {
    const content = { title: 'C:\\a.txt', provider: 'FileSystem', head: null, media: null, find: '', syntax: 'vs', psColors: null }
    const head = { path: 'C:\\a.txt', size: 3, truncated: false, binary: false, text: 'new' }
    const f = fakeTransport((cmd) => (cmd === 'viewer_content' ? content : cmd === 'viewer_request' ? head : undefined))
    const pc = createTauriApi(f.t)
    expect(await pc.viewerReload()).toEqual({ ...content, head, media: null })
    expect(f.calls.map((c) => c.cmd)).toEqual(['viewer_content', 'viewer_request'])
    expect(f.calls[1].args).toEqual({ op: 'read', args: { path: 'C:\\a.txt', max: 4 * 1024 * 1024 } })

    const fixed = fakeTransport((cmd) => (cmd === 'viewer_content' ? { ...content, provider: '' } : undefined))
    await expect(createTauriApi(fixed.t).viewerReload()).rejects.toThrow(/cannot be read again/)
    const bin = fakeTransport((cmd) => (cmd === 'viewer_content' ? content : { ...head, binary: true }))
    await expect(createTauriApi(bin.t).viewerReload()).rejects.toThrow(/binary/)
  })

  it("asks for a gallery window's thumbnails and files through its own requests", async () => {
    const f = fakeTransport(() => ({ thumbs: ['C:\\t.png'], size: 128 }))
    const items = [{ path: 'C:\\pics\\a.jpg', kind: 'file' as const }]
    expect(await createTauriApi(f.t).viewerRequest('thumbs', { items, size: 100 })).toEqual({ thumbs: ['C:\\t.png'], size: 128 })
    expect(f.calls).toEqual([{ cmd: 'viewer_request', args: { op: 'thumbs', args: { items, size: 100 } } }])
  })

  it("opens a document's link from a viewer window through Rust, which reads the file", async () => {
    const f = fakeTransport()
    await createTauriApi(f.t).viewerOpenLink('C:\\b.md', 'x')
    expect(f.calls).toEqual([{ cmd: 'viewer_open_link', args: { path: 'C:\\b.md', anchor: 'x' } }])
  })

  it('rejects members that are not ported, warning once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pc = createTauriApi(fakeTransport().t) as unknown as Record<string, () => Promise<unknown>>
    await expect(pc.notYetThere()).rejects.toThrow('tauri: notYetThere not ported')
    await expect(pc.notYetThere()).rejects.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('starts the first session with two channels and delivers their messages', async () => {
    const f = fakeTransport((cmd) => (cmd === 'start' ? { home: 'C:\\Users\\x', configPath: 'c', id: 1 } : undefined))
    const pc = createTauriApi(f.t)
    const data: [number, string][] = []
    const events: [number, unknown][] = []
    pc.onPtyData((id, d) => data.push([id, d]))
    const off = pc.onEvent((id, e) => events.push([id, e]))
    expect(await pc.start(80, 24)).toEqual({ home: 'C:\\Users\\x', configPath: 'c', id: 1 })
    expect(f.calls.find((c) => c.cmd === 'start')!.args).toMatchObject({ cols: 80, rows: 24 })
    expect(f.channels).toHaveLength(2)
    f.channels[0]({ id: 2, data: 'x' })
    f.channels[1]({ id: 2, e: { t: 'busy' } })
    off()
    f.channels[1]({ id: 2, e: { t: 'busy' } })
    expect(data).toEqual([[2, 'x']])
    expect(events).toEqual([[2, { t: 'busy' }]])
  })

  it('sends a request to a named session', async () => {
    const f = fakeTransport(() => null)
    await createTauriApi(f.t).request('run', { script: 'ls', kind: 'typed' }, 3)
    expect(f.calls.at(-1)).toMatchObject({ cmd: 'bridge_request', args: { op: 'run', args: { script: 'ls', kind: 'typed' }, session: 3 } })
  })

  it('maps requests and session calls to commands', async () => {
    const f = fakeTransport((cmd) => (cmd === 'bridge_request' ? { items: [] } : cmd === 'session_new' ? 3 : undefined))
    const pc = createTauriApi(f.t)
    expect(await pc.request('list', { path: 'C:\\' })).toEqual({ items: [] })
    expect(await pc.newSession(80, 24, 'C:\\', 'gci')).toBe(3)
    await pc.closeSession(3)
    await pc.overwriteAnswer(2, 'a1', 'skip')
    await pc.dialogRequest(2, 'dialogClose', { dialog: 'd1' })
    pc.activateSession(2)
    pc.ptyResize(2, 100, 30)
    await flush()
    expect(f.calls.filter((c) => !c.cmd.startsWith('keys_') && c.cmd !== 'config_raw').map((c) => [c.cmd, c.args])).toEqual([
      ['bridge_request', { op: 'list', args: { path: 'C:\\' } }],
      ['session_new', { cols: 80, rows: 24, cwd: 'C:\\', command: 'gci' }],
      ['session_close', { id: 3 }],
      ['overwrite_answer', { id: 2, ask: 'a1', answer: 'skip' }],
      ['dialog_request', { id: 2, op: 'dialogClose', args: { dialog: 'd1' } }],
      ['session_activate', { id: 2 }],
      ['pty_resize', { id: 2, cols: 100, rows: 30 }],
    ])
  })

  it('maps updates to commands, with one event channel for every listener', async () => {
    const f = fakeTransport((cmd) => (cmd === 'update_state' || cmd === 'update_check' ? { status: 'none' } : undefined))
    const pc = createTauriApi(f.t)
    expect(await pc.updateState()).toEqual({ status: 'none' })
    expect(await pc.checkUpdate()).toEqual({ status: 'none' })
    await pc.downloadUpdate()
    await pc.installUpdate()
    const a: unknown[] = []
    const b: unknown[] = []
    const offA = pc.onUpdate((s) => a.push(s))
    pc.onUpdate((s) => b.push(s))
    await flush()
    expect(f.calls.map((c) => c.cmd)).toEqual(['update_state', 'update_check', 'update_download', 'update_install', 'update_subscribe'])
    const post = f.channels.at(-1)!
    post({ status: 'available', version: '1.2.0' })
    offA()
    post({ status: 'downloading', version: '1.2.0', percent: 5 })
    expect(a).toEqual([{ status: 'available', version: '1.2.0' }])
    expect(b).toHaveLength(2)
  })

  it('shares and finishes drops of virtual files', async () => {
    const f = fakeTransport((cmd) => (cmd === 'drop_share' ? { names: ['Re_ ü.pdf'] } : undefined))
    const pc = createTauriApi(f.t)
    expect(await pc.dropShare(4)).toEqual({ names: ['Re_ ü.pdf'] })
    pc.dropFinish(4, 'move')
    await flush()
    expect(f.calls.map((c) => [c.cmd, c.args])).toEqual([
      ['drop_share', { id: 4 }],
      ['drop_finish', { id: 4, effect: 'move' }],
    ])
  })

  it('maps the Windows integration members to commands', async () => {
    const f = fakeTransport((cmd) => (cmd === 'shell_menu' ? { verb: null, invoked: false } : cmd === 'browse_path' ? 'C:\\x' : undefined))
    const pc = createTauriApi(f.t)
    await pc.icons([{ key: 'k', path: 'C:\\a.exe' }] as never)
    expect(await pc.shellMenu(['C:\\a'], 10, 20)).toEqual({ verb: null, invoked: false })
    await pc.shellMenu(['C:\\a'], 1, 2, true, 'properties')
    pc.startDrag(['C:\\a', 'C:\\b'])
    expect(await pc.browsePath(true, 'D:\\')).toBe('C:\\x')
    await pc.browsePath(false, 'D:\\', true)
    await pc.openUrl('https://zemires.io')
    await pc.openNotices('app')
    await pc.openPlugins()
    await pc.openLogs()
    pc.logEvent('action', { id: 'copy' })
    await flush()
    expect(f.calls.map((c) => [c.cmd, c.args])).toEqual([
      ['icons', { items: [{ key: 'k', path: 'C:\\a.exe' }] }],
      ['shell_menu', { paths: ['C:\\a'], x: 10, y: 20, extended: null, verb: null }],
      ['shell_menu', { paths: ['C:\\a'], x: 1, y: 2, extended: true, verb: 'properties' }],
      ['start_drag', { paths: ['C:\\a', 'C:\\b'] }],
      ['browse_path', { folder: true, start: 'D:\\', programs: false }],
      ['browse_path', { folder: false, start: 'D:\\', programs: true }],
      ['open_url', { url: 'https://zemires.io' }],
      ['open_notices', { which: 'app' }],
      ['open_user_path', { kind: 'plugins' }],
      ['open_user_path', { kind: 'logs' }],
      ['log_event', { event: 'action', fields: { id: 'copy' } }],
    ])
  })

  it('opens config.json and keys.ps1, which Rust creates when missing', async () => {
    const f = fakeTransport()
    const pc = createTauriApi(f.t)
    await pc.openConfig()
    await pc.openKeys()
    expect(f.calls).toEqual([
      { cmd: 'open_user_path', args: { kind: 'config' } },
      { cmd: 'open_user_path', args: { kind: 'keys' } },
    ])
  })

  it('tells the About dialog it runs on Tauri and WebView2', async () => {
    const pc = createTauriApi(fakeTransport((cmd) => (cmd === 'about' ? { version: '1.2.3', tauri: '2.13.1' } : undefined)).t, {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/150.0.1.2 Safari/537.36 Edg/150.0.1.2',
    })
    expect(await pc.about()).toEqual({ version: '1.2.3', electron: '', chrome: '150.0.1.2', node: '', tauri: '2.13.1' })
  })

  it('reads and writes clipboard text through Rust', async () => {
    const f = fakeTransport((cmd) => (cmd === 'clipboard_read_text' ? 'hello' : undefined))
    const clip = tauriClipboard(f.t)
    expect(await clip.readText()).toBe('hello')
    await clip.writeText('a\r\nb')
    expect(f.calls.map((c) => [c.cmd, c.args])).toEqual([
      ['clipboard_read_text', {}],
      ['clipboard_write_text', { text: 'a\r\nb' }],
    ])
  })

  it('keeps terminal input in order: one write in flight, what is typed meanwhile goes next as one', async () => {
    const f = fakeTransport()
    const pc = createTauriApi(f.t)
    f.hold()
    pc.ptyWrite(1, 'a')
    pc.ptyWrite(1, 'b')
    pc.ptyWrite(1, 'c')
    await flush()
    expect(f.calls.map((c) => c.args.data)).toEqual(['a'])
    f.release()
    await flush()
    await flush()
    expect(f.calls.map((c) => c.args.data)).toEqual(['a', 'bc'])
  })

  it('sends only the latest selection while one is in flight', async () => {
    const f = fakeTransport()
    const pc = createTauriApi(f.t)
    const snap = (dir: string): PanelSnapshot => ({ dir }) as unknown as PanelSnapshot
    f.hold()
    pc.setSelection(snap('1'), snap('x'))
    pc.setSelection(snap('2'), snap('x'))
    pc.setSelection(snap('3'), snap('x'))
    await flush()
    f.release()
    await flush()
    await flush()
    expect(f.calls.map((c) => (c.args.active as { dir: string }).dir)).toEqual(['1', '3'])
  })
})

describe('tauriTransport', () => {
  it('rejects with an Error: a Rust command fails with a plain string, which has no message to show', async () => {
    const internals = { invoke: vi.fn(async (): Promise<never> => Promise.reject('ExpiredToken: The provided token has expired.')) }
    vi.stubGlobal('window', { __TAURI_INTERNALS__: internals })
    try {
      const failed = await createTauriApi(tauriTransport).request('list', { path: 'S3:\\dev\\data' }).catch((e: unknown) => e)
      expect(failed).toBeInstanceOf(Error)
      expect((failed as Error).message).toBe('ExpiredToken: The provided token has expired.')
      const own = new Error('already one')
      internals.invoke.mockRejectedValueOnce(own)
      await expect(tauriTransport.invoke('about')).rejects.toBe(own)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('followTitle', () => {
  it('sends the title at once and on every change, only the latest while one is pending', async () => {
    const f = fakeTransport()
    const doc = { title: '~\\a', head: null as never }
    let changed = (): void => {}
    followTitle(f.t, doc, (cb) => (changed = cb))
    await flush()
    f.hold()
    doc.title = '~\\b'
    changed()
    doc.title = '~\\c'
    changed()
    doc.title = '~\\d'
    changed()
    changed()
    f.release()
    await flush()
    f.release()
    await flush()
    expect(f.calls.filter((c) => c.cmd === 'set_title').map((c) => c.args.title)).toEqual(['~\\a', '~\\b', '~\\d'])
  })
})