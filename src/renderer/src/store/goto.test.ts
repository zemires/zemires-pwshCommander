// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SearchPlace, SearchReply } from '@shared/ipc'
import { store } from './index'
import { emptyPanel, newSessionInfo } from './types'

const found = (...names: string[]): SearchReply => ({ items: names.map((p) => ({ p, s: 1, m: 2, h: [] })), total: names.length, files: 9, busy: false, ms: 0 })
const git: SearchPlace = { root: 'D:\\r', kind: 'git', git: true }

const searchPlace = vi.fn<(path: string) => Promise<SearchPlace>>()
const searchQuery = vi.fn<(root: string, text: string, limit: number, rescan: boolean, budget: number | null, definitions: boolean) => Promise<SearchReply>>()
const searchOpened = vi.fn<(path: string) => Promise<void>>()
const ptyWrite = vi.fn()
let run: ReturnType<typeof vi.spyOn>
let load: ReturnType<typeof vi.spyOn>
let flash: ReturnType<typeof vi.spyOn>

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0)
}
const commands = (): string[] => run.mock.calls.map((c: unknown[]) => String(c[0]))
const names = (): string[] => store.state.goto?.items.map((i) => i.p) ?? []

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { pc: { searchPlace, searchQuery, searchOpened, ptyWrite, request: vi.fn().mockResolvedValue({}), setSelection: vi.fn() } })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  searchPlace.mockReset().mockResolvedValue(git)
  searchQuery.mockReset().mockResolvedValue(found('src/a.ts', 'src/b.ts'))
  searchOpened.mockReset().mockResolvedValue()
  run = vi.spyOn(store, 'run').mockResolvedValue(true)
  load = vi.spyOn(store, 'load').mockResolvedValue(true)
  flash = vi.spyOn(store, 'flash').mockImplementation(() => undefined)
  Object.assign(store, { gotoRoot: '', gotoAgreed: [], gotoStale: false, gotoHeld: [], gotoEchoes: 0 })
  store.set({ sessions: [{ ...newSessionInfo(1, 1), ready: true }], activeSession: 1, ready: true, busy: false })
  store.set({ left: { ...emptyPanel(), path: 'D:\\r\\src', provider: 'FileSystem' }, active: 'left', dialog: null, goto: null, list: null })
})
afterEach(async () => {
  store.closeGoto()
  await settle()
  store.set({ list: null, dialog: null })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('go to file: opening', () => {
  it('searches the work tree of the panel at once', async () => {
    void store.goToFile()
    expect(store.state.goto).not.toBeNull()
    await settle()
    expect(searchPlace).toHaveBeenCalledWith('D:\\r\\src')
    expect(searchQuery).toHaveBeenCalledWith('D:\\r', '', 100, false, null, false)
    expect(names()).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('indexes nothing before the user agreed, and asks once', async () => {
    searchPlace.mockResolvedValue({ root: 'D:\\r\\src', kind: 'folder', git: false })
    void store.goToFile()
    await settle()
    expect(store.state.goto?.ask).toBe(true)
    store.gotoType('a')
    await settle()
    expect(searchQuery).not.toHaveBeenCalled()
    store.gotoAgree()
    await settle()
    expect(searchQuery).toHaveBeenCalledWith('D:\\r\\src', 'a', 100, false, null, false)
    store.closeGoto()
    void store.goToFile()
    await settle()
    expect(store.state.goto?.ask).toBe(false)
  })

  it.each([['Archive', 'archives'], ['Registry', 'folders on disk']])('says why it does not work in %s', async (provider, why) => {
    store.set({ left: { ...store.state.left, provider } })
    await store.goToFile()
    expect(flash).toHaveBeenCalledWith(expect.stringContaining(why))
    expect(store.state.goto).toBeNull()
    expect(searchPlace).not.toHaveBeenCalled()
  })

  it('renews the index after a terminal command, once', async () => {
    store.gotoStale = true
    void store.goToFile()
    await settle()
    store.gotoType('a')
    await settle()
    expect(searchQuery.mock.calls.map((c) => c[3])).toEqual([true, false])
  })
})

describe('go to file: searching', () => {
  it('sends one search at a time and ends with the last text', async () => {
    let answer: (r: SearchReply) => void = () => undefined
    searchQuery.mockImplementationOnce(() => new Promise((r) => (answer = r)))
    void store.goToFile()
    await settle()
    for (const t of ['b', 'b.', 'b.t']) store.gotoType(t)
    await settle()
    expect(searchQuery).toHaveBeenCalledTimes(1)
    searchQuery.mockResolvedValue(found('src/b.ts'))
    answer(found('old'))
    await settle()
    expect(searchQuery.mock.calls.map((c) => c[1])).toEqual(['', 'b.t'])
    expect(names()).toEqual(['src/b.ts'])
  })

  it('asks again while the index is built, keeping the cursor on its file', async () => {
    searchQuery.mockResolvedValueOnce({ ...found('src/a.ts', 'src/b.ts'), busy: true })
    void store.goToFile()
    await settle()
    store.gotoMove('cursorDown')
    searchQuery.mockResolvedValue(found('new', 'src/a.ts', 'src/b.ts'))
    await vi.advanceTimersByTimeAsync(300)
    expect(store.state.goto?.cursor).toBe(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(searchQuery).toHaveBeenCalledTimes(2)
  })

  it('drops an answer that comes after closing, and serves a popup opened meanwhile', async () => {
    let answer: (r: SearchReply) => void = () => undefined
    searchQuery.mockImplementationOnce(() => new Promise((r) => (answer = r)))
    void store.goToFile()
    await settle()
    store.closeGoto()
    void store.goToFile()
    await settle()
    answer(found('old'))
    await settle()
    expect(names()).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('shows an error, and Ctrl+R tries again', async () => {
    searchQuery.mockRejectedValueOnce(new Error('The search helper ended'))
    void store.goToFile()
    await settle()
    expect(store.state.goto?.error).toBe('The search helper ended')
    store.gotoRescan()
    await settle()
    expect(store.state.goto?.error).toBeNull()
    expect(names()).toHaveLength(2)
  })
})

describe('go to file: actions', () => {
  beforeEach(async () => {
    void store.goToFile()
    await settle()
    store.gotoMove('cursorDown')
  })

  it('goes to the file in the active panel', () => {
    store.gotoAction('open')
    expect(load).toHaveBeenCalledWith('left', 'D:\\r\\src', { focusName: 'b.ts' })
    expect(store.state.goto).toBeNull()
  })

  it('edits with the editor from the settings, as a command', () => {
    store.gotoAction('edit')
    expect(String(run.mock.calls[0][0])).toContain("'D:\\r\\src\\b.ts'")
  })

  it('views on top of the popup and steps through the results', () => {
    const view = vi.spyOn(store, 'viewPath').mockImplementation(() => undefined)
    store.gotoAction('view')
    expect(store.nextViewable(1)).toBeNull()
    store.viewStep(-1)
    expect(view.mock.calls.map((c) => c[0])).toEqual(['D:\\r\\src\\b.ts', 'D:\\r\\src\\a.ts'])
    expect(store.state.goto?.cursor).toBe(0)
  })

  it('puts the path on the command line, and the results into the list popup', () => {
    store.gotoAction('commandLine')
    expect(ptyWrite).toHaveBeenCalledWith(expect.anything(), 'D:\\r\\src\\b.ts ')
    store.set({ goto: { place: git, ask: false, text: 'x', items: found('src/a.ts').items, total: 1, files: 1, more: false, busy: false, started: true, cursor: 0, error: null } })
    store.gotoAction('list')
    expect(store.state.list?.items).toEqual([{ n: 'a.ts', d: false, s: 1, m: 2000, a: '', p: 'D:\\r\\src\\a.ts' }])
  })
})

describe('the index lets go of its folder', () => {
  it('before the folder or one above it is renamed, moved or deleted', async () => {
    store.gotoRoot = 'D:\\r'
    store.set({ left: { ...emptyPanel(), path: 'D:\\', provider: 'FileSystem', entries: [{ n: 'r', d: true, s: -1, m: 0, a: '' }] } })
    let stopped: (ok: boolean) => void = () => undefined
    run.mockImplementationOnce(() => new Promise<boolean>((r) => (stopped = r)))
    store.commitRename('r2')
    expect(commands()).toEqual(['Stop-PcFileIndex'])
    stopped(true)
    await settle()
    expect(commands()[1]).toMatch(/^Rename-/)
  })

  it('and stays open for anything else', () => {
    store.gotoRoot = 'D:\\r'
    const then = vi.fn()
    store.releaseIndex(['D:\\r\\src', 'D:\\r2'], then)
    expect(then).toHaveBeenCalledTimes(1)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('go to file: text in files', () => {
  const match = (p: string, l: number) => ({ p, s: 1, m: 2, h: [[0, 3]] as [number, number][], l, o: 0, t: 'abc' })
  const matches = (...items: ReturnType<typeof match>[]): SearchReply => ({ items, total: items.length, files: 9, busy: false, ms: 0, cut: false, more: false })
  const open = async (text: string): Promise<void> => {
    void store.goToFile()
    await settle()
    searchQuery.mockClear()
    store.gotoType(text)
    await settle()
  }

  it('searches from three letters on', async () => {
    await open('/ab')
    expect(searchQuery).not.toHaveBeenCalled()
    expect(names()).toEqual([])
    searchQuery.mockResolvedValue(matches(match('a.ts', 7)))
    store.gotoType('/abc')
    await settle()
    expect(searchQuery).toHaveBeenCalledWith('D:\\r', 'abc', 100, false, 100, false)
    expect(store.state.goto?.items[0].l).toBe(7)
  })

  it('finds definitions, and opens the viewer at their line', async () => {
    const view = vi.spyOn(store, 'viewPath').mockImplementation(() => undefined)
    searchQuery.mockResolvedValue(matches(match('a.ts', 7)))
    await open('@abc')
    expect(searchQuery).toHaveBeenCalledWith('D:\\r', 'abc', 100, false, 100, true)
    store.gotoAction('view')
    expect(view).toHaveBeenCalledWith('D:\\r\\a.ts', 'FileSystem', 1, 'abc', false, false, 7)
  })

  it('takes more time once when the first try did not get through all files', async () => {
    searchQuery.mockResolvedValue({ ...matches(), cut: true, more: true })
    await open('/rare')
    await vi.advanceTimersByTimeAsync(2000)
    expect(searchQuery.mock.calls.map((c) => c[4])).toEqual([100, 1500])
    expect(store.state.goto?.more).toBe(true)
  })

  it('never searches text in a cloud folder', async () => {
    searchPlace.mockResolvedValue({ root: 'D:\\r', kind: 'cloud', git: false })
    await open('/abcdef')
    store.gotoType('@abcdef')
    await settle()
    expect(searchQuery).not.toHaveBeenCalled()
  })

  it('opens viewer and editor at the line, and lists each file once', async () => {
    const view = vi.spyOn(store, 'viewPath').mockImplementation(() => undefined)
    const config = store.state.config
    store.set({ config: { ...config, editor: 'code -g {path}:{line}' } })
    searchQuery.mockResolvedValue(matches(match('a.ts', 7), match('a.ts', 9), match('b.ts', 1)))
    await open('/abc')
    store.gotoMove('cursorDown')
    store.gotoAction('view')
    expect(view).toHaveBeenCalledWith('D:\\r\\a.ts', 'FileSystem', 1, 'abc', false, false, 9)
    store.gotoAction('edit')
    expect(run.mock.calls[0][0]).toBe("code -g 'D:\\r\\a.ts:9'")
    store.set({ config })
    await open('/abc')
    store.gotoAction('list')
    expect(store.state.list?.items.map((i) => i.n)).toEqual(['a.ts', 'b.ts'])
  })

  it('opens a file at the line typed after its name', async () => {
    const view = vi.spyOn(store, 'viewPath').mockImplementation(() => undefined)
    await open('a.ts:120')
    expect(searchQuery).toHaveBeenCalledWith('D:\\r', 'a.ts', 100, false, null, false)
    store.gotoAction('view')
    expect(view).toHaveBeenCalledWith('D:\\r\\src\\a.ts', 'FileSystem', 1, undefined, false, false, 120)
  })
})

describe('go to file: files opened', () => {
  it('remembers files opened from the popup, not those only named', async () => {
    vi.spyOn(store, 'viewPath').mockImplementation(() => undefined)
    void store.goToFile()
    await settle()
    store.gotoAction('view')
    expect(searchOpened.mock.calls).toEqual([['D:\\r\\src\\a.ts']])
    store.gotoAction('commandLine')
    expect(searchOpened).toHaveBeenCalledTimes(1)
  })

  it('remembers files shown and edited in a panel, and goes on when that fails', () => {
    const view = vi.spyOn(store, 'viewPath').mockImplementation(() => undefined)
    vi.spyOn(store, 'cursorEntry').mockReturnValue({ n: 'x.ts', d: false, s: 1, m: 1, a: '' })
    searchOpened.mockRejectedValue(new Error('no'))
    const at = store.panel().path
    store.viewItem()
    expect(view).toHaveBeenCalledTimes(1)
    store.dispatch('edit')
    expect(run).toHaveBeenCalledTimes(1)
    expect(searchOpened.mock.calls).toEqual([[`${at}\\x.ts`], [`${at}\\x.ts`]])
    const p = store.panel()
    vi.spyOn(store, 'panel').mockReturnValue({ ...p, provider: 'Registry' })
    store.viewItem()
    expect(searchOpened).toHaveBeenCalledTimes(2)
  })
})

describe('go to file: its commands in the terminal', () => {
  const prompt = (): void => store.onEvent(store.state.activeSession, { t: 'prompt', location: 'D:\\', success: true })
  const open = async (): Promise<void> => {
    searchQuery.mockResolvedValueOnce({ ...found('src/a.ts'), started: true })
    void store.goToFile()
    await settle()
  }
  beforeEach(() => {
    vi.spyOn(store, 'reload').mockResolvedValue(undefined as never)
  })

  it('shows opening an index, not the searches', async () => {
    await open()
    store.gotoType('a')
    store.gotoType('ab')
    await settle()
    expect(commands()).toEqual(["Start-PcFileIndex 'D:\\r'"])
  })

  it('does not read the folder again because of its own command, but after one of the user', async () => {
    await open()
    prompt()
    expect(store.gotoStale).toBe(false)
    prompt()
    expect(store.gotoStale).toBe(true)
  })

  it('searches at once while a command runs, and shows its command at the prompt', async () => {
    store.set({ busy: true })
    await open()
    expect(names()).toEqual(['src/a.ts'])
    store.gotoRescan()
    store.gotoRescan()
    await settle()
    expect(searchQuery.mock.calls.some((c) => c[3])).toBe(true)
    expect(run).not.toHaveBeenCalled()
    store.set({ busy: false })
    prompt()
    expect(commands()).toEqual(["Start-PcFileIndex 'D:\\r'", 'Update-PcFileIndex'])
  })

  it('shows nothing late for an index closed meanwhile', async () => {
    store.set({ busy: true })
    await open()
    store.onEvent(store.state.activeSession, { t: 'index', root: null })
    store.set({ busy: false })
    prompt()
    expect(run).not.toHaveBeenCalled()
  })

  it('reads the folder again with the command, then searches', async () => {
    await open()
    searchQuery.mockClear()
    store.gotoRescan()
    await settle()
    expect(commands()[1]).toBe('Update-PcFileIndex')
    expect(searchQuery.mock.calls.map((c) => c[3])).toEqual([false])
  })

  it('does not ask about a folder that was named in the terminal', async () => {
    searchPlace.mockResolvedValue({ root: 'D:\\r\\src', kind: 'folder', git: false })
    store.onEvent(store.state.activeSession, { t: 'index', root: 'D:\\r\\src' })
    void store.goToFile()
    await settle()
    expect(store.state.goto?.ask).toBe(false)
  })
})
