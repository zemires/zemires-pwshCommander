// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Entry } from '@shared/protocol'
import { store } from './index'
import { emptyPanel, type Panel } from './types'

// What the panels do with archives: read-only ones refuse changes before any command is sent.

const file = (n: string): Entry => ({ n, d: false, s: 1, m: 0, a: '' })
const panel = (o: Partial<Panel>, ...names: string[]): Panel => ({ ...emptyPanel(), entries: names.map(file), ...o })
const disk = (path: string, ...names: string[]): Panel => panel({ path, provider: 'FileSystem' }, ...names)
const inside = (archive: string, write: boolean, ...names: string[]): Panel => panel({ path: archive, provider: 'Archive', archive, archiveWrite: write }, ...names)

let run: ReturnType<typeof vi.spyOn>
let flash: ReturnType<typeof vi.spyOn>
let load: ReturnType<typeof vi.spyOn>
const request = vi.fn()

function show(left: Panel, right: Panel): void {
  store.set({ left, right, active: 'left', dialog: null })
}

/** Confirms the open dialog; value: what is typed into it. */
function submit(value?: string): void {
  const d = store.state.dialog
  if (d?.kind === 'input') d.onSubmit(value ?? d.value, false, false)
  else if (d?.kind === 'confirm') d.onConfirm()
  else throw new Error('no dialog: ' + JSON.stringify(flash.mock.calls))
}
const sent = (): string => String(run.mock.calls.at(-1)?.[0])

beforeEach(() => {
  vi.stubGlobal('window', { pc: { request, dropFinish: vi.fn() } })
  run = vi.spyOn(store, 'run').mockResolvedValue(true)
  flash = vi.spyOn(store, 'flash').mockImplementation(() => undefined)
  load = vi.spyOn(store, 'load').mockResolvedValue(true)
})
afterEach(() => {
  store.set({ dialog: null })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('read-only archives', () => {
  it.each(['move', 'mkdir', 'delete', 'deletePermanent', 'rename'])('refuses %s in one', (action) => {
    show(inside('C:\\a\\b.7z', false, 'x.txt'), disk('D:\\t'))
    store.actions[action]()
    expect(flash).toHaveBeenCalledWith(expect.stringContaining('b.7z is read-only'))
    expect(store.state.dialog).toBeNull()
    expect(store.state.left.renaming).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses to paste and drop into one, and to copy or move there', async () => {
    show(inside('C:\\a\\b.rar', false), disk('D:\\t', 'x.txt'))
    request.mockResolvedValue({ paths: ['D:\\t\\x.txt'], cut: false })
    await store.pasteFiles()
    store.dropFiles('left', ['D:\\t\\x.txt'], undefined, false)
    store.set({ active: 'right' })
    store.actions.copy()
    store.actions.move()
    expect(flash.mock.calls.filter(([m]: unknown[]) => String(m).includes('b.rar is read-only'))).toHaveLength(4)
    expect(run).not.toHaveBeenCalled()
    expect(store.state.dialog).toBeNull()
  })

  it('copies out of one', () => {
    show(inside('C:\\a\\b.7z', false, 'x.txt'), disk('D:\\t'))
    store.actions.copy()
    submit()
    expect(sent()).toMatch(/^Copy-PcArchiveItem .* -Destination 'D:\\t'$/)
  })

  it('changes one that can be written', () => {
    show(inside('C:\\a\\b.tar.gz', true, 'x.txt'), disk('D:\\t'))
    store.actions.move()
    submit()
    expect(sent()).toMatch(/^Move-PcArchiveItem /)
    store.actions.delete()
    submit()
    expect(sent()).toMatch(/^Remove-PcArchiveItem /)
  })
})

describe('archives in the panels', () => {
  it.each(['b.zip', 'b.tar.gz', 'b.7z', 'b.rar', 'log.gz'])('opens %s like a folder with Enter', (n) => {
    show(disk('C:\\a', n), disk('D:\\t'))
    store.actions.open()
    expect(load).toHaveBeenCalledWith('left', `C:\\a\\${n}`)
  })

  it('opens any file as an archive, but not one inside an archive', () => {
    show(disk('C:\\a', 'report.docx'), disk('D:\\t'))
    store.actions.openArchive()
    expect(load).toHaveBeenCalledWith('left', 'C:\\a\\report.docx')
    load.mockClear()
    show(inside('C:\\a\\b.zip', true, 'in.docx'), disk('D:\\t'))
    store.actions.openArchive()
    expect(load).not.toHaveBeenCalled()
    expect(flash).toHaveBeenCalledWith(expect.stringContaining('copy it out first'))
  })

  it('unpacks every format', () => {
    show(disk('C:\\a', 'b.tar.gz'), disk('D:\\t'))
    store.actions.unpack()
    expect(store.state.dialog).toMatchObject({ option2: { label: 'Into subfolder "b"' } })
    submit()
    expect(sent()).toMatch(/^Expand-PcArchive /)
  })

  it('moves an archive like any file: the proposed name is a file name, not a place in an archive', () => {
    show(disk('C:\\a', 'b.7z'), disk('D:\\t'))
    store.actions.move()
    submit()
    expect(sent()).toMatch(/^Move-PcItem .*'D:\\t\\b\.7z'/)
    // Into the archive the other panel shows, and into one named in the dialog.
    show(disk('C:\\a', 'b.7z'), inside('D:\\t\\c.zip', true))
    store.actions.copy()
    submit()
    expect(sent()).toMatch(/^Copy-PcArchiveItem .*'D:\\t\\c\.zip'/)
    show(disk('C:\\a', 'x.txt'), disk('D:\\t'))
    store.actions.copy()
    submit('D:\\t\\c.tar.zst')
    expect(sent()).toMatch(/^Copy-PcArchiveItem /)
  })

  it('knows the archive a panel shows under another name', () => {
    show(disk('C:\\a', 'x.txt'), inside('D:\\t\\app.jar', false))
    store.set({ active: 'left' })
    expect(store.isArchiveTarget('D:\\t\\app.jar\\lib')).toBe(true)
    expect(store.isArchiveTarget('D:\\t\\app.jars')).toBe(false)
  })
})

describe('the pack dialog', () => {
  const choice = () => {
    const d = store.state.dialog
    if (d?.kind !== 'input' || !d.choice) throw new Error('no choice')
    return { d, c: d.choice }
  }

  it('offers the formats, and the name follows the chosen one', () => {
    show(disk('C:\\a', 'x.txt', 'y.txt'), disk('D:\\t'))
    store.set({ left: { ...store.state.left, selected: new Set(['x.txt', 'y.txt']) } })
    store.actions.pack()
    const { d, c } = choice()
    expect(c.options.map((o) => o.value)).toEqual(['.zip', '.7z', '.tar', '.tar.gz', '.tar.bz2', '.tar.zst'])
    expect(c.of(d.value)).toBe('.zip')
    expect(c.apply(d.value, '.tar.gz')).toBe('D:\\t\\a.tar.gz')
    // A single compressed file holds one file only.
    expect(c.of('D:\\t\\a.gz')).toBe('')
  })

  it('offers the single compressed files for one file, not for a folder', () => {
    show(disk('C:\\a', 'x.txt'), disk('D:\\t'))
    store.actions.pack()
    const { d, c } = choice()
    expect(c.options.map((o) => o.value)).toContain('.gz')
    expect(c.apply(d.value, '.gz')).toBe('D:\\t\\x.txt.gz')
    submit(c.apply(d.value, '.7z'))
    expect(sent()).toBe("Compress-PcArchive -LiteralPath 'C:\\a\\x.txt' -DestinationPath 'D:\\t\\x.7z'")
    show({ ...disk('C:\\a'), entries: [{ ...file('sub'), d: true }] }, disk('D:\\t'))
    store.actions.pack()
    expect(choice().c.options.map((o) => o.value)).not.toContain('.gz')
  })
})
