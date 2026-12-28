// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The item menu on a panel's path: its entries act on the panel's own folder, not on the cursor or the selection.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Entry, PanelSnapshot, PcKeysDef } from '@shared/protocol'
import { UP } from '../lib/entries'
import { store } from './index'
import { emptyPanel } from './types'

const entry = (n: string, d = false): Entry => ({ n, d, s: 0, m: 0, a: '' })
const git = { provider: [], path: [], tag: ['git'] }
const setSelection = vi.fn<(active: PanelSnapshot, other: PanelSnapshot) => void>()
const shellMenu = vi.fn()
let run: ReturnType<typeof vi.spyOn>
let load: ReturnType<typeof vi.spyOn>

const labels = (): string[] | undefined => store.state.contextMenu?.items.map((i) => (i.separator ? '-' : i.label))
/** As ContextMenu.tsx does: the menu closes, the entry runs, then DialogHost's effect. */
const choose = (label: string): void => {
  const item = store.state.contextMenu?.items.find((i) => i.label === label)
  if (!item) throw new Error(`no entry ${label}`)
  store.closeContextMenu()
  item.run?.()
  store.pathMenuClosed()
}
const target = (): PanelSnapshot | undefined => setSelection.mock.lastCall?.[0]

beforeEach(() => {
  setSelection.mockReset()
  shellMenu.mockReset().mockResolvedValue({ verb: null, invoked: false })
  vi.stubGlobal('window', { pc: { request: vi.fn().mockResolvedValue({}), setSelection, shellMenu, ptyWrite: vi.fn(), logEvent: vi.fn() } })
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => fn())
  store.selectionScheduled = false
  vi.spyOn(store, 'flash').mockImplementation(() => undefined)
  run = vi.spyOn(store, 'run').mockResolvedValue(true)
  load = vi.spyOn(store, 'load').mockImplementation((async (side: 'left' | 'right', path: string) => {
    store.set({ [side]: { ...emptyPanel(), path, parent: 'D:\\', provider: 'FileSystem', entries: [UP, entry('other', true), entry('src', true)], cursor: 2 } })
    return true
  }) as never)
  const entries = [UP, entry('a.txt'), entry('b.txt')]
  store.set({
    left: { ...emptyPanel(), path: 'D:\\r\\src', parent: 'D:\\r', provider: 'FileSystem', tags: ['git'], entries, cursor: 1, selected: new Set(['a.txt', 'b.txt']) },
    right: { ...emptyPanel(), path: 'E:\\to', parent: 'E:\\', provider: 'FileSystem', entries: [UP] },
    active: 'right',
    contextMenu: null,
    dialog: null,
    list: null,
    goto: null,
    keysDef: {
      keys: [],
      commands: [{ name: 'git-stage', script: 'Add-GitItem $selPaths', scope: git }],
      menu: [
        { title: 'Open', action: 'open' },
        { title: 'View', action: 'view', target: 'file' },
        { separator: true },
        { title: 'Copy', action: 'copy' },
        { title: 'Rename', action: 'rename' },
        { title: 'New folder…', action: 'mkdir' },
        { title: 'Delete', action: 'delete' },
        { title: 'Calculate size', action: 'toggleSelectSize', target: 'dir' },
        { title: 'Stage', action: 'git-stage', scope: git },
        { title: 'Ask', prompt: 'About it: ', edit: true },
        { title: 'Path', action: 'pathToCmd' },
        { title: 'Windows menu…', action: 'shellMenu' },
      ],
      errors: [],
    } as unknown as PcKeysDef,
  })
})
afterEach(() => {
  store.endFolderTarget()
  store.set({ contextMenu: null, dialog: null, keysDef: null })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("the item menu on a panel's path", () => {
  it("shows the folder's entries, activates the panel and makes the folder $selPaths while open", () => {
    store.openPathMenu('left', 5, 6)
    expect(store.state.active).toBe('left')
    expect(labels()).toEqual(['Copy', 'Rename', 'New folder…', 'Delete', 'Stage', 'Ask', 'Path', 'Windows menu…'])
    expect(target()).toMatchObject({ selected: [], cursor: 'D:\\r\\src' })
    store.closeContextMenu()
    store.pathMenuClosed()
    expect(target()?.selected).toEqual(['D:\\r\\src\\a.txt', 'D:\\r\\src\\b.txt'])
    expect(store.state.left.cursor).toBe(1)
  })

  it('Copy takes the folder, not the selection', () => {
    store.openPathMenu('left', 5, 6)
    choose('Copy')
    const d = store.state.dialog
    expect(d).toMatchObject({ kind: 'input', title: 'Copy "src"', value: 'E:\\to' })
    if (d?.kind === 'input') d.onSubmit('E:\\to', false, false)
    expect(run.mock.lastCall?.[0]).toBe("Copy-PcItem -LiteralPath 'D:\\r\\src' -Destination 'E:\\to'")
    expect(store.targets()).toEqual(['a.txt', 'b.txt'])
  })

  it('a PowerShell command keeps the folder as $selPaths until it ran', async () => {
    let finish!: (ok: boolean) => void
    run.mockReturnValue(new Promise<boolean>((r) => (finish = r)) as never)
    store.openPathMenu('left', 5, 6)
    choose('Stage')
    expect(run.mock.lastCall?.[0]).toBe('Add-GitItem $selPaths')
    expect(target()?.cursor).toBe('D:\\r\\src')
    finish(true)
    await vi.waitFor(() => expect(target()?.selected).toHaveLength(2))
  })

  it('another action started meanwhile is about the selection again', () => {
    run.mockReturnValue(new Promise(() => undefined) as never)
    store.openPathMenu('left', 5, 6)
    choose('Stage')
    store.dispatch('delete')
    expect(target()?.selected).toHaveLength(2)
    expect(store.state.dialog).toMatchObject({ message: expect.stringContaining('2 items') })
  })

  it.each(['Rename', 'Delete'])('%s goes to the parent folder first', async (label) => {
    store.openPathMenu('left', 5, 6)
    choose(label)
    await vi.waitFor(() => expect(store.state.left.renaming || store.state.dialog !== null).toBe(true))
    expect(load).toHaveBeenCalledWith('left', 'D:\\r', { focusName: 'src' })
    expect(store.targets()).toEqual(['src'])
    if (label === 'Delete') expect(store.state.dialog).toMatchObject({ message: expect.stringContaining('"src"') })
  })

  it('New folder creates it in the open folder', () => {
    store.openPathMenu('left', 5, 6)
    choose('New folder…')
    const d = store.state.dialog
    expect(d).toMatchObject({ kind: 'input', title: 'New folder' })
    if (d?.kind === 'input') d.onSubmit('new', false, false)
    // The shell is in that folder, so the name is relative.
    expect(store.shellLocation).toBe('D:\\r\\src')
    expect(run.mock.lastCall?.[0]).toContain("-Path 'new'")
    expect(load).not.toHaveBeenCalled()
  })

  it('New folder below the Azure root is a container, not a connection', () => {
    store.setPanel('left', { provider: 'Azure', path: 'Az:\\acct', parent: 'Az:\\', tags: [] })
    store.openPathMenu('left', 5, 6)
    choose('New folder…')
    expect(store.state.dialog).toMatchObject({ title: 'New folder' })
  })

  it('an agent prompt names the folder, the command line gets its path, the Windows menu is the folder’s', () => {
    const prompt = vi.spyOn(store, 'agentPrompt').mockImplementation(() => undefined)
    const put = vi.spyOn(store, 'putOnCommandLine').mockImplementation(() => undefined)
    store.openPathMenu('left', 5, 6)
    choose('Ask')
    expect(prompt).toHaveBeenCalledWith("The selected item is 'D:\\r\\src'. About it: ", true)
    store.openPathMenu('left', 5, 6)
    choose('Path')
    expect(put.mock.lastCall?.[0]).toContain('D:\\r\\src')
    store.openPathMenu('left', 5, 6)
    choose('Windows menu…')
    expect(shellMenu).toHaveBeenCalledWith(['D:\\r\\src'], 5, 6, false, undefined)
  })

  it('a drive root has no copy, rename or delete', () => {
    store.setPanel('left', { path: 'D:\\', parent: null })
    store.openPathMenu('left', 5, 6)
    expect(labels()).toEqual(['New folder…', 'Stage', 'Ask', 'Path', 'Windows menu…'])
    expect(target()?.cursor).toBe('D:\\')
  })

  it("an archive's root is the archive file", () => {
    store.setPanel('left', { provider: 'Archive', path: 'D:\\r\\a.zip', archive: 'D:\\r\\a.zip', parent: 'D:\\r', tags: [] })
    store.openPathMenu('left', 5, 6)
    expect(labels()).toContain('View')
    expect(target()).toMatchObject({ provider: 'FileSystem', cursor: 'D:\\r\\a.zip' })
    choose('Copy')
    const d = store.state.dialog
    if (d?.kind === 'input') d.onSubmit('E:\\to', false, false)
    expect(run.mock.lastCall?.[0]).toBe("Copy-PcItem -LiteralPath 'a.zip' -Destination 'E:\\to'")
  })
})
