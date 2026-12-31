// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SelectionPair } from '@shared/protocol'
import { store } from './index'
import { emptyPanel, newSessionInfo, type OverwriteAsk } from './types'

interface Sent {
  op: string
  args: { script?: string; path?: string; sel?: SelectionPair; dir?: string; kind?: string }
  session?: number
  reply: (v: unknown) => void
  fail: (e: Error) => void
}

const DIR = 'D:\\w'
let sent: Sent[]
const ptyWrite = vi.fn()
const newSession = vi.fn<(cols: number, rows: number, cwd: string, command?: string) => Promise<number>>()
let flash: ReturnType<typeof vi.spyOn>
let load: ReturnType<typeof vi.spyOn>

const settle = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms)
}
const runs = (): Sent[] => sent.filter((s) => s.op === 'run')
const scripts = (): string[] => runs().map((s) => s.args.script ?? '')
const prompt = (id = 1, location = DIR): void => store.onEvent(id, { t: 'prompt', location, success: true })
const busy = (id = 1, command = 'npm run dev'): void => store.onEvent(id, { t: 'busy', command })
const ask = () => {
  const d = store.state.dialog
  if (d?.kind !== 'busy') throw new Error(`no busy question but ${d?.kind ?? 'no dialog'}`)
  return d.ask
}
const entry = (n: string) => ({ n, d: false, s: 1, m: 0, a: '' })
const select = (...names: string[]): void => store.set({ left: { ...store.state.left, selected: new Set(names) } })
/** Starts an action and waits until the question shows. */
const asked = async (script: string): Promise<{ done: Promise<boolean> }> => {
  const done = store.run(script)
  await settle(1000)
  return { done }
}

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  ptyWrite.mockReset()
  newSession.mockReset().mockResolvedValue(7)
  const request = (op: string, args: Sent['args'], session?: number): Promise<unknown> =>
    new Promise((reply, fail) => sent.push({ op, args, session, reply, fail }))
  vi.stubGlobal('window', {
    pc: { request, ptyWrite, newSession, setSelection: vi.fn(), activateSession: vi.fn(), closeSession: vi.fn().mockResolvedValue(undefined), dialogRequest: vi.fn() },
    setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
  })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  flash = vi.spyOn(store, 'flash').mockImplementation(() => undefined)
  load = vi.spyOn(store, 'load').mockResolvedValue(true)
  vi.spyOn(store, 'reload').mockResolvedValue(undefined as never)
  vi.spyOn(store, 'startIntro').mockImplementation(() => undefined)
  Object.assign(store, { started: true, busyAsks: [], overwriteAsks: [], formQueue: [], licenceAsk: null, updateAsk: false, gotoRoot: '', gotoHeld: [], gotoEchoes: 0, returnFocusOnPrompt: false })
  store.set({
    sessions: [{ ...newSessionInfo(1, 1), ready: true, location: DIR }],
    activeSession: 1,
    ready: true,
    busy: false,
    left: { ...emptyPanel(), path: DIR, provider: 'FileSystem', entries: ['a', 'b'].map(entry) },
    right: { ...emptyPanel(), path: 'D:\\t', provider: 'FileSystem' },
    active: 'left',
    focus: 'panel',
    dialog: null,
    list: null,
  })
  store.shellLocation = DIR
})
afterEach(() => {
  store.busyAsks = []
  store.set({ dialog: null, list: null, sessions: [{ ...newSessionInfo(1, 1) }], ready: false, busy: false })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('an action at the prompt', () => {
  it('runs at once, in the folder where the shell is', () => {
    select('a')
    void store.run('x')
    expect(runs()).toHaveLength(1)
    expect(runs()[0].args).toMatchObject({ script: 'x', kind: 'typed', sel: { active: { selected: ['D:\\w\\a'] } } })
    expect(runs()[0].args.dir).toBeUndefined()
  })
})

describe('an action while a command runs', () => {
  beforeEach(() => busy())

  it('runs without a question when the command ends within a second', async () => {
    void store.run('x')
    await settle(500)
    prompt()
    await settle(2000)
    expect(store.state.dialog).toBeNull()
    expect(scripts()).toEqual(['x'])
  })

  it('asks after a second', async () => {
    await asked('x')
    expect(ask()).toMatchObject({ script: 'x', session: 1, tabs: true, stopFailed: false })
    expect(runs()).toEqual([])
  })

  it('never asks about the app’s own commands', async () => {
    void store.run('x', { kind: 'silent', queue: true })
    expect(scripts()).toEqual(['x'])
    await settle(1000)
    expect(store.state.dialog).toBeNull()
  })

  it('does nothing on Cancel', async () => {
    const { done } = await asked('x')
    store.answerBusy(ask(), 'cancel')
    expect(await done).toBe(false)
    prompt()
    await settle()
    expect(store.state.dialog).toBeNull()
    expect(runs()).toEqual([])
  })

  it('waits for the end, in the order the actions were started, one per prompt', async () => {
    await asked('one')
    store.answerBusy(ask(), 'later')
    expect(store.state.dialog).toBeNull()
    await asked('two')
    store.answerBusy(ask(), 'later')
    expect(store.session(1)?.waiting).toBe(2)
    prompt()
    await settle()
    expect(scripts()).toEqual(['one'])
    expect(store.session(1)?.waiting).toBe(1)
    busy(1, 'one')
    prompt()
    await settle()
    expect(scripts()).toEqual(['one', 'two'])
    expect(store.session(1)?.waiting).toBe(0)
  })

  it('goes on with the next one when an action could not start', async () => {
    await asked('one')
    store.answerBusy(ask(), 'later')
    await asked('two')
    store.answerBusy(ask(), 'later')
    prompt()
    await settle()
    // Its folder is gone: the bridge runs nothing, so no prompt follows.
    runs()[0].fail(new Error('Cannot find path'))
    await settle()
    expect(flash).toHaveBeenCalledWith('Cannot find path')
    expect(scripts()).toEqual(['one', 'two'])
  })

  it('works on the files and the folder it was started with', async () => {
    select('a')
    await asked('x')
    store.answerBusy(ask(), 'later')
    select('b')
    store.shellLocation = 'D:\\elsewhere'
    prompt(1, 'D:\\elsewhere')
    await settle()
    expect(runs()[0].args.sel?.active.selected).toEqual(['D:\\w\\a'])
    expect(runs()[0].args.dir).toBe(DIR)
  })

  it('stops the command and runs before what waits', async () => {
    await asked('waits')
    store.answerBusy(ask(), 'later')
    await asked('x')
    store.answerBusy(ask(), 'stop')
    expect(ptyWrite).toHaveBeenCalledWith(1, '\x03')
    expect(store.state.dialog).toBeNull()
    prompt()
    await settle()
    expect(scripts()).toEqual(['x'])
    await settle(5000)
    expect(store.state.dialog).toBeNull()
  })

  it('asks again when the command does not stop', async () => {
    await asked('x')
    store.answerBusy(ask(), 'stop')
    await settle(2999)
    expect(store.state.dialog).toBeNull()
    await settle(1)
    expect(ask().stopFailed).toBe(true)
    expect(runs()).toEqual([])
  })

  it('runs once when the command ends while the question is open', async () => {
    await asked('x')
    prompt()
    await settle(5000)
    expect(store.state.dialog).toBeNull()
    expect(scripts()).toEqual(['x'])
  })

  it('leaves an open overwrite question alone and follows it', async () => {
    const o = { session: 1, e: { ask: 'q' } } as unknown as OverwriteAsk
    store.askOverwrite(o)
    await asked('x')
    expect(store.state.dialog?.kind).toBe('overwrite')
    store.overwriteAsks = []
    store.openDialog(null)
    expect(ask().script).toBe('x')
  })

  it('covers the viewer an action was started from, and gives it back', async () => {
    const viewer = { kind: 'viewer', title: 'D:\\w\\a', head: null, error: null } as never
    store.set({ dialog: viewer })
    await asked('x')
    store.answerBusy(ask(), 'later')
    expect(store.state.dialog).toBe(viewer)
  })

  it('drops what waits when its tab is closed, and says so', async () => {
    store.set({ sessions: [...store.state.sessions, { ...newSessionInfo(2, 2), ready: true }] })
    const { done } = await asked('x')
    store.answerBusy(ask(), 'later')
    store.removeSession(1)
    expect(await done).toBe(false)
    expect(flash).toHaveBeenCalledWith('1 waiting action was dropped: its terminal tab was closed')
    expect(runs()).toEqual([])
  })

  it('drops what waits when its shell exits, and the other tab goes on', async () => {
    store.set({ sessions: [...store.state.sessions, { ...newSessionInfo(2, 2), ready: true }] })
    const { done } = await asked('x')
    store.onEvent(1, { t: 'exit', code: 0 })
    expect(await done).toBe(false)
    expect(store.state.dialog).toBeNull()
    expect(store.state.ready).toBe(true)
  })

  it('says so too when the action was still asked about', async () => {
    store.set({ sessions: [...store.state.sessions, { ...newSessionInfo(2, 2), ready: true }] })
    await asked('x')
    store.removeSession(1)
    expect(flash).toHaveBeenCalledWith('1 waiting action was dropped: its terminal tab was closed')
  })

  it('drops what waits on request', async () => {
    const { done } = await asked('x')
    store.answerBusy(ask(), 'later')
    store.dropWaiting(1)
    expect(await done).toBe(false)
    expect(store.session(1)?.waiting).toBe(0)
  })
})

describe('an action sent to another tab', () => {
  it('takes an idle one, and leaves the panel where it is', async () => {
    store.set({ sessions: [...store.state.sessions, { ...newSessionInfo(2, 2), ready: true, location: 'D:\\x' }] })
    busy()
    select('a')
    await asked('x')
    store.answerBusy(ask(), 'tab')
    await settle()
    expect(newSession).not.toHaveBeenCalled()
    expect(runs()[0]).toMatchObject({ session: 2, args: { script: 'x', dir: DIR, sel: { active: { selected: ['D:\\w\\a'] } } } })
    expect(store.state.activeSession).toBe(2)
    expect(load).not.toHaveBeenCalled()
    expect(store.state.left.path).toBe(DIR)
    expect(store.state.focus).toBe('panel')
  })

  it('opens a new one when none is idle', async () => {
    busy()
    await asked('x')
    store.answerBusy(ask(), 'tab')
    await settle()
    expect(newSession).toHaveBeenCalledTimes(1)
    expect(runs()[0]).toMatchObject({ session: 7, args: { script: 'x', dir: DIR } })
    expect(store.state.activeSession).toBe(7)
  })

  it('runs once when the command ends while the tab opens', async () => {
    let opened: (id: number) => void = () => undefined
    newSession.mockImplementation(() => new Promise((r) => (opened = r)))
    busy()
    await asked('x')
    store.answerBusy(ask(), 'tab')
    prompt()
    await settle()
    expect(runs()).toEqual([])
    opened(7)
    await settle()
    expect(runs().map((r) => r.session)).toEqual([7])
  })

  it('asks again when no tab could be opened', async () => {
    newSession.mockRejectedValue(new Error('no pwsh'))
    busy()
    await asked('x')
    store.answerBusy(ask(), 'tab')
    await settle()
    expect(flash).toHaveBeenCalledWith('no pwsh')
    expect(ask().script).toBe('x')
    expect(runs()).toEqual([])
  })
})

describe('an action whose dialog was open when a script changed the panel', () => {
  // The script went to another folder: the panel follows, the selection is gone.
  const moved = (): void => {
    store.set({ left: { ...store.state.left, path: 'D:\\other', entries: ['x', 'y'].map(entry), selected: new Set() } })
    store.shellLocation = 'D:\\other'
  }
  const names = ['a', 'b', 'c', 'd']
  const four = names.map((n) => `D:\\w\\${n}`)
  beforeEach(() => {
    store.set({ left: { ...store.state.left, entries: names.map(entry), selected: new Set(names) } })
  })
  const sentWith = async (confirm: () => void): Promise<void> => {
    moved()
    confirm()
    await settle()
    expect(runs()[0].args.dir).toBe(DIR)
    expect(runs()[0].args.sel?.active.selected).toEqual(four)
  }
  const submit = (): void => {
    const d = store.state.dialog
    if (d?.kind !== 'input') throw new Error('no input dialog')
    d.onSubmit('D:\\t', false, false)
  }

  it('deletes what the question named', async () => {
    store.remove(true)
    await sentWith(() => {
      const d = store.state.dialog
      if (d?.kind !== 'confirm') throw new Error('no question')
      d.onConfirm()
    })
    expect(scripts()[0]).toContain('$selPaths')
  })
  it('copies them', async () => {
    store.transfer('copy')
    await sentWith(submit)
  })
  it('copies them within their folder', async () => {
    store.copyHere()
    await sentWith(submit)
  })
  it('packs them', async () => {
    store.pack()
    await sentWith(submit)
  })
  it('unpacks them', async () => {
    const zips = names.map((n) => `${n}.zip`)
    store.set({ left: { ...store.state.left, entries: zips.map(entry), selected: new Set(zips) } })
    store.unpack()
    moved()
    submit()
    await settle()
    expect(runs()[0].args.dir).toBe(DIR)
    expect(runs()[0].args.sel?.active.selected).toEqual(zips.map((n) => `D:\\w\\${n}`))
  })
  it.each(['copy', 'delete'])('%s in the list popup: its items, not another list’s', async (action) => {
    const list = (paths: string[]): never =>
      ({ title: 'Found', provider: 'FileSystem', items: paths.map((p) => ({ n: p, p, d: false })), format: null, cursor: 0, selected: new Set(paths.keys()), actions: new Map() }) as never
    store.set({ list: list(four) })
    store.listAction(action)
    store.set({ list: list(['D:\\other\\x']) })
    await sentWith(() => {
      const d = store.state.dialog
      if (d?.kind === 'confirm') d.onConfirm()
      else submit()
    })
  })
  it('searches them', async () => {
    store.find()
    await sentWith(() => {
      const d = store.state.dialog
      if (d?.kind !== 'find') throw new Error('no find dialog')
      d.onSubmit(d.options, true)
    })
  })
})

describe('the order of what waits', () => {
  const later = async (script: string): Promise<void> => {
    await asked(script)
    store.answerBusy(ask(), 'later')
  }

  it('is the order they were started in, also for one that is still asked about', async () => {
    busy()
    await later('one')
    await asked('two')
    prompt()
    await settle()
    expect(scripts()).toEqual(['one'])
    expect(store.state.dialog).toBeNull()
    expect(store.session(1)?.waiting).toBe(1)
    busy(1, 'one')
    prompt()
    await settle()
    expect(scripts()).toEqual(['one', 'two'])
  })

  it('lets one go per prompt when the reply comes after it', async () => {
    busy()
    await later('one')
    await later('two')
    await later('three')
    prompt()
    await settle()
    busy(1, 'one')
    prompt()
    runs()[0].reply({ success: true })
    await settle()
    expect(scripts()).toEqual(['one', 'two'])
    expect(store.session(1)?.waiting).toBe(1)
  })
})

describe('the shell’s folder after a late action', () => {
  const cds = (): Sent[] => sent.filter((s) => s.op === 'cd')
  /** The action waits; the user browses to D:\b before it runs. */
  const late = async (kind: 'typed' | 'silent' = 'typed'): Promise<void> => {
    busy()
    void store.run('x', { kind })
    await settle(1000)
    store.answerBusy(ask(), 'later')
    browse('D:\\b')
    prompt(1, 'D:\\b')
    await settle()
    sent = sent.filter((s) => s.op !== 'cd')
  }
  const browse = (path: string): void => {
    store.set({ left: { ...store.state.left, path } })
    store.syncShell()
  }

  it('is the panel’s again', async () => {
    await late()
    expect(runs()[0].args.dir).toBe(DIR)
    busy(1, 'x')
    runs()[0].reply({ success: true })
    prompt(1, DIR)
    await settle()
    expect(cds().map((c) => c.args.path)).toEqual(['D:\\b'])
    expect(load).not.toHaveBeenCalled()
    expect(store.state.left.path).toBe('D:\\b')
    // Once: the next prompt sends nothing more.
    prompt(1, 'D:\\b')
    expect(cds()).toHaveLength(1)
  })

  it('is the one the user browsed to while the action ran', async () => {
    await late()
    busy(1, 'x')
    browse('D:\\c')
    prompt(1, DIR)
    await settle()
    expect(cds().at(-1)?.args.path).toBe('D:\\c')
    expect(store.shellLocation).toBe('D:\\c')
  })

  it('stays where the action itself went', async () => {
    await late()
    busy(1, 'x')
    store.onEvent(1, { t: 'loc', path: 'D:\\new', provider: 'FileSystem' })
    runs()[0].reply({ success: true })
    await settle()
    prompt(1, 'D:\\new')
    await settle()
    expect(cds()).toEqual([])
  })

  it('stays there also when the reply comes after the prompt', async () => {
    await late()
    busy(1, 'x')
    store.onEvent(1, { t: 'loc', path: 'D:\\new', provider: 'FileSystem' })
    prompt(1, 'D:\\new')
    runs()[0].reply({ success: true })
    await settle()
    // Later the user goes to the action's folder themself: that is no reason to leave it.
    prompt(1, DIR)
    expect(cds()).toEqual([])
  })

  it('does not become the folder of an action started meanwhile', async () => {
    await late('silent')
    // No busy event for a silent one: the terminal looks idle, but the shell is in D:\w.
    void store.run('Remove-Item a')
    expect(runs()[1].args).toMatchObject({ script: 'Remove-Item a', dir: 'D:\\b' })
  })

  it('comes back after a silent action, which gives no prompt', async () => {
    await late('silent')
    runs()[0].reply(null)
    await settle()
    expect(cds().map((c) => c.args.path)).toEqual(['D:\\b'])
  })

  it('is left alone when the action could not go to its folder', async () => {
    await late()
    runs()[0].fail(new Error('gone'))
    await settle()
    prompt(1, 'D:\\b')
    expect(cds()).toEqual([])
  })

  it('is the tab’s own again when the user is in another tab', async () => {
    store.set({ sessions: [...store.state.sessions, { ...newSessionInfo(2, 2), ready: true, location: 'D:\\x' }] })
    await late()
    store.switchSession(2, false, { keepPanel: true })
    busy(1, 'x')
    prompt(1, DIR)
    await settle()
    expect(cds()).toMatchObject([{ session: 1, args: { path: 'D:\\b' } }])
  })
})

describe('closing the file index before a move', () => {
  it('asks once, about the move, and closes it with the move', async () => {
    store.gotoRoot = DIR
    busy()
    store.releaseIndex([DIR],() => void store.run('Move-Item a b'))
    await settle(1000)
    expect(ask().script).toBe('Move-Item a b')
    expect(store.gotoRoot).toBe(DIR)
    store.answerBusy(ask(), 'later')
    prompt()
    await settle()
    expect(scripts()).toEqual(['Stop-PcFileIndex; Move-Item a b'])
    expect(store.gotoRoot).toBe('')
  })

  it('keeps it when the move is cancelled', async () => {
    store.gotoRoot = DIR
    busy()
    store.releaseIndex([DIR],() => void store.run('Move-Item a b'))
    await settle(1000)
    store.answerBusy(ask(), 'cancel')
    await settle()
    expect(store.gotoRoot).toBe(DIR)
    prompt()
    void store.run('other')
    expect(scripts()).toEqual(['other'])
  })
})

describe('what belongs to its session', () => {
  it('OK in a plugin’s dialog waits for it, without another tab', async () => {
    const dialogRequest = vi.fn().mockResolvedValue({ success: true })
    window.pc.dialogRequest = dialogRequest
    busy()
    select('a')
    store.formOk({ session: 1, e: { id: '1f', title: 'Rename files' } } as never, { n: 1 }, false)
    await settle(1000)
    expect(ask()).toMatchObject({ script: 'Rename files', tabs: false })
    expect(dialogRequest).not.toHaveBeenCalled()
    store.answerBusy(ask(), 'later')
    select('b')
    prompt()
    await settle()
    expect(dialogRequest).toHaveBeenCalledWith(1, 'dialogOk', expect.objectContaining({ dialog: '1f', values: { n: 1 }, dir: DIR, sel: expect.objectContaining({ active: expect.objectContaining({ selected: ['D:\\w\\a'] }) }) }))
  })

  it('OK in another tab’s dialog runs in that tab’s folder', async () => {
    const dialogRequest = vi.fn().mockResolvedValue({ success: true })
    window.pc.dialogRequest = dialogRequest
    store.set({ sessions: [...store.state.sessions, { ...newSessionInfo(2, 2), ready: true }] })
    prompt(2, 'D:\\two')
    busy(2)
    store.formOk({ session: 2, e: { id: '1f', title: 'Rename files' } } as never, {}, false)
    await settle(1000)
    store.answerBusy(ask(), 'later')
    prompt(2, 'D:\\two')
    await settle()
    expect(dialogRequest).toHaveBeenCalledWith(2, 'dialogOk', expect.objectContaining({ dir: 'D:\\two' }))
  })

  it('a cancelled OK forgets the dialog', async () => {
    const dialogRequest = vi.fn().mockResolvedValue({})
    window.pc.dialogRequest = dialogRequest
    busy()
    store.formOk({ session: 1, e: { id: '1f', title: 'Rename files' } } as never, {}, false)
    await settle(1000)
    store.answerBusy(ask(), 'cancel')
    await settle()
    expect(dialogRequest.mock.calls).toEqual([[1, 'dialogClose', { dialog: '1f' }]])
  })

  const agentToolResult = vi.fn()
  const change = async (): Promise<void> => {
    agentToolResult.mockReset()
    window.pc.agentToolResult = agentToolResult
    window.pc.agentCancel = vi.fn()
    store.set({ agentAllowChanges: true })
    busy()
    void store.runChange({ id: 'c1', name: 'new_folder', args: JSON.stringify({ path: 'n' }) } as never)
    await settle(1000)
  }

  it('an agent’s command asks, and Cancel tells the agent', async () => {
    await change()
    expect(ask().tabs).toBe(false)
    store.answerBusy(ask(), 'cancel')
    await settle()
    expect(agentToolResult).toHaveBeenCalledWith('c1', expect.stringContaining('The user declined this change'))
    expect(runs()).toEqual([])
  })

  it('an agent’s command that waits is dropped when the agent is stopped', async () => {
    await change()
    store.answerBusy(ask(), 'later')
    store.agentCancel()
    prompt()
    await settle()
    expect(runs()).toEqual([])
    expect(store.session(1)?.waiting).toBe(0)
  })
})

describe('Stop on the strip', () => {
  it('sends Ctrl+C to that session, only while a command runs there', () => {
    store.stopCommand(1)
    expect(ptyWrite).not.toHaveBeenCalled()
    busy()
    store.stopCommand(1)
    expect(ptyWrite.mock.calls).toEqual([[1, '\x03']])
  })
})

describe('the retry as administrator', () => {
  it('keeps the selection of the action', async () => {
    select('a')
    void store.run('Remove-Item $selPaths')
    runs()[0].reply({ success: false, denied: true })
    await settle()
    select('b')
    const d = store.state.dialog
    if (d?.kind !== 'confirm') throw new Error('no question')
    d.onConfirm()
    await settle()
    expect(runs()[1].args.sel?.active.selected).toEqual(['D:\\w\\a'])
    expect(runs()[1].args.dir).toBe(DIR)
  })
})
