// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Entry } from '@shared/protocol'
import { UP } from '../lib/entries'
import { store } from './index'
import { emptyPanel } from './types'

const entry = (n: string, d = false): Entry => ({ n, d, s: 0, t: 0, a: '' }) as unknown as Entry
const shellMenu = vi.fn()
let load: ReturnType<typeof vi.spyOn>
let flash: ReturnType<typeof vi.spyOn>
let entriesInParent: Entry[]

beforeEach(() => {
  entriesInParent = [UP, entry('other', true), entry('src', true)]
  shellMenu.mockReset().mockResolvedValue({ verb: null, invoked: false })
  vi.stubGlobal('window', { pc: { shellMenu, request: vi.fn().mockResolvedValue({}), setSelection: vi.fn() } })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  flash = vi.spyOn(store, 'flash').mockImplementation(() => undefined)
  load = vi.spyOn(store, 'load').mockImplementation((async (side: 'left' | 'right', path: string, opts: { focusName?: string }) => {
    const cursor = Math.max(0, entriesInParent.findIndex((e) => e.n === opts.focusName))
    store.set({ [side]: { ...emptyPanel(), path, provider: 'FileSystem', entries: entriesInParent, cursor } })
    return true
  }) as never)
  const p = { ...emptyPanel(), path: 'D:\\r\\src', parent: 'D:\\r', provider: 'FileSystem', entries: [UP, entry('a.txt'), entry('b.txt')], cursor: 1 }
  store.set({ left: p, right: { ...p, selected: new Set(['b.txt']) }, active: 'left', contextMenu: null })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("the folder's Windows menu", () => {
  it("opens for the panel's folder, activates the panel and keeps cursor and selection", async () => {
    await store.openFolderMenu('right', 10, 20, true)
    expect(shellMenu).toHaveBeenCalledWith(['D:\\r\\src'], 10, 20, true, undefined)
    expect(store.state.active).toBe('right')
    expect(store.state.right.cursor).toBe(1)
    expect([...store.state.right.selected]).toEqual(['b.txt'])
    expect(load).not.toHaveBeenCalled()
  })

  it('is not offered outside the file system', async () => {
    store.setPanel('left', { provider: 'Registry', path: 'HKCU:\\Software' })
    await store.openFolderMenu('left', 1, 2)
    expect(shellMenu).not.toHaveBeenCalled()
    expect(flash).toHaveBeenCalled()
  })

  it.each([
    ['the path', () => store.openFolderMenu('left', 1, 2)],
    ['..', () => store.openShellMenu('left', 0, 1, 2)],
  ])('Rename from %s renames the folder in its parent, not the item at the cursor', async (_from, open) => {
    shellMenu.mockResolvedValue({ verb: 'rename', invoked: false })
    await open()
    expect(load).toHaveBeenCalledWith('left', 'D:\\r', { focusName: 'src' })
    expect(store.state.left.renaming).toBe(true)
    expect(store.cursorEntry('left')?.n).toBe('src')
  })

  it('Rename does not start on another item when the parent does not list the folder', async () => {
    entriesInParent = [entry('other', true)]
    shellMenu.mockResolvedValue({ verb: 'rename', invoked: false })
    await store.openFolderMenu('left', 1, 2)
    expect(store.state.left.renaming).toBe(false)
    expect(flash).toHaveBeenCalled()
  })

  it('Rename on a drive root only says why not', async () => {
    store.setPanel('left', { path: 'D:\\', parent: null })
    shellMenu.mockResolvedValue({ verb: 'rename', invoked: false })
    await store.openFolderMenu('left', 1, 2)
    expect(load).not.toHaveBeenCalled()
    expect(store.state.left.renaming).toBe(false)
    expect(flash).toHaveBeenCalled()
  })
})
