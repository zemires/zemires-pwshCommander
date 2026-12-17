import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config'
import type { PanelSnapshot } from '@shared/protocol'
import { buildUserKeys } from '@shared/keysfile'
import { createTauriApi, followTitle, tauriClipboard, type Transport } from './tauri'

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

  it('saves only known config keys with the right type, as Electron main does', async () => {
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

  it('creates the user keys.ps1 from the template and legacy config keys before a session starts', async () => {
    const f = fakeTransport((cmd) =>
      cmd === 'keys_read' ? null : cmd === 'config_raw' ? { keys: { F2: 'rename' } } : cmd === 'start' ? { home: 'h', configPath: 'c', id: 1 } : undefined,
    )
    const pc = createTauriApi(f.t)
    await pc.start(80, 24)
    const cmds = f.calls.map((c) => c.cmd)
    expect(cmds.indexOf('keys_write')).toBeLessThan(cmds.indexOf('start'))
    const write = f.calls.find((c) => c.cmd === 'keys_write')!
    expect(write.args.text).toBe(buildUserKeys({ keys: { F2: 'rename' } }))
    expect(write.args.backup).toBe(false)
  })

  it('moves an old full copy of the default keys.ps1 aside, and leaves a user overlay alone', async () => {
    const old = fakeTransport((cmd) => (cmd === 'keys_read' ? OLD_COPY : cmd === 'session_new' ? 2 : undefined))
    await createTauriApi(old.t).newSession(80, 24, '')
    expect(old.calls.find((c) => c.cmd === 'keys_write')!.args).toEqual({ text: buildUserKeys({}), backup: true })

    const mine = fakeTransport((cmd) => (cmd === 'keys_read' ? 'Set-PcKey F2 rename\n' : cmd === 'session_new' ? 2 : undefined))
    await createTauriApi(mine.t).newSession(80, 24, '')
    expect(mine.calls.some((c) => c.cmd === 'keys_write')).toBe(false)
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

  it('streams virtual dropped files as raw bytes, the name URI-encoded', async () => {
    const f = fakeTransport((cmd) => (cmd === 'drop_start' ? 4 : cmd === 'drop_write' ? 'C:\\t\\Re_ ü.pdf' : undefined))
    const pc = createTauriApi(f.t)
    const id = await pc.dropStart()
    const data = new Uint8Array([1, 2, 3])
    expect(await pc.dropWrite(id, 2, 'Re: ü.pdf', data)).toBe('C:\\t\\Re_ ü.pdf')
    pc.dropEnd(id)
    await flush()
    expect(f.calls.map((c) => [c.cmd, c.args])).toEqual([
      ['drop_start', {}],
      ['drop_write', { body: data, headers: { 'x-drop-id': '4', 'x-drop-index': '2', 'x-drop-name': 'Re%3A%20%C3%BC.pdf' } }],
      ['drop_end', { id: 4 }],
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
    await pc.openUrl('https://zemires.io')
    await pc.openNotices('app')
    await pc.openPlugins()
    await flush()
    expect(f.calls.map((c) => [c.cmd, c.args])).toEqual([
      ['icons', { items: [{ key: 'k', path: 'C:\\a.exe' }] }],
      ['shell_menu', { paths: ['C:\\a'], x: 10, y: 20, extended: null, verb: null }],
      ['shell_menu', { paths: ['C:\\a'], x: 1, y: 2, extended: true, verb: 'properties' }],
      ['start_drag', { paths: ['C:\\a', 'C:\\b'] }],
      ['browse_path', { folder: true, start: 'D:\\' }],
      ['open_url', { url: 'https://zemires.io' }],
      ['open_notices', { which: 'app' }],
      ['open_user_path', { kind: 'plugins' }],
    ])
  })

  it('opens config.json with the defaults for a missing file, and keys.ps1 after creating it', async () => {
    const f = fakeTransport((cmd) => (cmd === 'keys_read' ? null : cmd === 'config_raw' ? {} : undefined))
    const pc = createTauriApi(f.t)
    await pc.openConfig()
    await pc.openKeys()
    const opens = f.calls.filter((c) => c.cmd === 'open_user_path')
    expect(opens[0].args).toEqual({ kind: 'config', defaultText: JSON.stringify(DEFAULT_CONFIG, null, 2) })
    expect(opens[1].args).toEqual({ kind: 'keys' })
    const cmds = f.calls.map((c) => c.cmd)
    expect(cmds.indexOf('keys_write')).toBeLessThan(cmds.lastIndexOf('open_user_path'))
  })

  it('tells the About dialog it runs on Tauri and WebView2', async () => {
    const pc = createTauriApi(fakeTransport((cmd) => (cmd === 'about' ? { version: '1.2.3', tauri: '2.13.1' } : undefined)).t, {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/150.0.1.2 Safari/537.36 Edg/150.0.1.2',
    })
    expect(await pc.about()).toEqual({ version: '1.2.3', electron: 'none (Tauri 2.13.1)', chrome: '150.0.1.2 (WebView2)', node: 'none' })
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