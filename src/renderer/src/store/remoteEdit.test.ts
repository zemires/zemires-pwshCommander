// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { store } from './index'
import { emptyPanel, type Panel } from './types'

// F4 on drives whose files are not on disk, and what the bridge says about their saves.

const panel = (path: string, provider: string, content: boolean): Panel => ({ ...emptyPanel(), path, provider, content, entries: [{ n: "it's.txt", d: false, s: 1, m: 0, a: '' }] })
let run: ReturnType<typeof vi.spyOn>
let flash: ReturnType<typeof vi.spyOn>
let reload: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.stubGlobal('window', { pc: { request: vi.fn(), searchOpened: vi.fn().mockResolvedValue(undefined) } })
  run = vi.spyOn(store, 'run').mockResolvedValue(true)
  flash = vi.spyOn(store, 'flash').mockImplementation(() => undefined)
  reload = vi.spyOn(store, 'reload').mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('remote edit', () => {
  it('types Edit-PcItem on a content drive and the editor itself on disk', () => {
    const { config } = store.state
    try {
      store.set({ active: 'left', config: { ...config, editor: 'vim {path}', editorInTerminal: true }, left: panel('SFTP:\\web01\\etc', 'SFTP', true) })
      store.actions.edit()
      expect(run).toHaveBeenLastCalledWith("Edit-PcItem 'SFTP:\\web01\\etc\\it''s.txt'", { terminal: true })
      store.set({ left: panel('D:\\x', 'FileSystem', false) })
      store.actions.edit()
      expect(run).toHaveBeenLastCalledWith("vim 'D:\\x\\it''s.txt'", { terminal: true })
    } finally {
      store.set({ config })
    }
  })

  it('tells about a save, and reloads the panels that show the file', () => {
    store.set({ left: panel('SFTP:\\web01\\etc', 'SFTP', true), right: panel('SFTP:\\web01', 'SFTP', true) })
    store.onEvent(1, { t: 'saved', path: 'SFTP:\\web01\\etc\\hosts', error: null })
    expect(flash).toHaveBeenLastCalledWith('Saved SFTP:\\web01\\etc\\hosts')
    expect(reload.mock.calls).toEqual([['left']])
    store.onEvent(1, { t: 'saved', path: 'SFTP:\\web01\\etc\\hosts', error: 'denied' })
    expect(flash).toHaveBeenLastCalledWith('SFTP:\\web01\\etc\\hosts was not saved: denied')
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
