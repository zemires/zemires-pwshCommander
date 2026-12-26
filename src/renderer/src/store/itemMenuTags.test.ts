// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The item menu on folders whose own tags bring -Tag entries (#327): a repository's root seen from its parent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Entry, PcKeysDef } from '@shared/protocol'
import { UP } from '../lib/entries'
import { store } from './index'
import { emptyPanel } from './types'

const entry = (n: string, d = false): Entry => ({ n, d, s: 0, t: 0, a: '' }) as unknown as Entry
const scope = { provider: [], path: [], tag: ['git'] }
const request = vi.fn()
let run: ReturnType<typeof vi.spyOn>
const labels = (): string[] | undefined => store.state.contextMenu?.items.map((i) => i.label)

beforeEach(() => {
  request.mockReset().mockResolvedValue({ tags: ['git'] })
  vi.stubGlobal('window', { pc: { request, setSelection: vi.fn(), logEvent: vi.fn() } })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  run = vi.spyOn(store, 'run').mockResolvedValue(undefined as never)
  const p = { ...emptyPanel(), path: 'D:\\r', parent: 'D:\\', provider: 'FileSystem', entries: [UP, entry('repo', true), entry('repo2', true), entry('a.txt')], cursor: 1 }
  store.set({
    left: p,
    right: p,
    active: 'left',
    contextMenu: null,
    keysDef: {
      keys: [],
      commands: [{ name: 'git-stage', script: 'Add-GitItem $selPaths', scope }],
      menu: [{ title: 'Open', action: 'open' }, { title: 'Stage', action: 'git-stage', scope }, { title: 'Blame', action: 'git-blame', target: 'file', scope }],
      errors: [],
    } as unknown as PcKeysDef,
  })
})
afterEach(() => {
  store.set({ contextMenu: null, keysDef: null })
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("the item menu with the folders' own tags", () => {
  it('shows and runs -Tag entries on a tagged folder in an untagged one', async () => {
    await store.openContextMenu('left', 1, 5, 6)
    expect(request).toHaveBeenCalledWith('folderTags', { paths: ['D:\\r\\repo'], tags: ['git'] })
    expect(labels()).toEqual(['Open', 'Stage'])
    store.state.contextMenu?.items[1].run?.()
    expect(run).toHaveBeenCalledWith('Add-GitItem $selPaths', expect.anything())
  })

  it('asks for all selected folders', async () => {
    store.setPanel('left', { selected: new Set(['repo', 'repo2']) })
    await store.openContextMenu('left', undefined, 5, 6)
    expect(request).toHaveBeenCalledWith('folderTags', { paths: ['D:\\r\\repo', 'D:\\r\\repo2'], tags: ['git'] })
  })

  it('leaves them out when the folder has no such tag or the question fails', async () => {
    request.mockResolvedValue({ tags: [] })
    await store.openContextMenu('left', 1, 5, 6)
    expect(labels()).toEqual(['Open'])
    request.mockRejectedValue(new Error('no'))
    await store.openContextMenu('left', 1, 5, 6)
    expect(labels()).toEqual(['Open'])
  })

  it('opens at once, without asking, for files and in a tagged folder', () => {
    void store.openContextMenu('left', 3, 5, 6)
    expect(labels()).toEqual(['Open'])
    store.setPanel('left', { tags: ['git'] })
    void store.openContextMenu('left', 1, 5, 6)
    expect(labels()).toEqual(['Open', 'Stage'])
    expect(request.mock.calls.filter((c) => c[0] === 'folderTags')).toEqual([])
  })

  it('does not wait long for the answer', async () => {
    vi.useFakeTimers()
    request.mockReturnValue(new Promise(() => undefined))
    const opened = store.openContextMenu('left', 1, 5, 6)
    await vi.advanceTimersByTimeAsync(1000)
    await opened
    expect(labels()).toEqual(['Open'])
  })

  it('does not open when the cursor moved on meanwhile', async () => {
    const opened = store.openContextMenu('left', 1, 5, 6)
    store.setPanel('left', { cursor: 3 })
    await opened
    expect(store.state.contextMenu).toBeNull()
  })
})
