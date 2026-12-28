// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, mergeConfig } from '@shared/config'
import { narrowColumns, PANEL_SPLITTER, panelShare } from '../lib/layout'
import { panelColumns } from '../lib/columns'
import { store } from './index'

const saveConfig = vi.fn()

beforeEach(() => {
  saveConfig.mockReset().mockResolvedValue(DEFAULT_CONFIG)
  vi.stubGlobal('window', { pc: { saveConfig } })
  store.set({ config: DEFAULT_CONFIG })
})
afterEach(() => vi.unstubAllGlobals())

describe('the panel splitter (#198)', () => {
  it('starts in the middle, and a broken value in config.json falls back', () => {
    expect(mergeConfig({}).panelSplit).toBe(0.5)
    expect(mergeConfig({ panelSplit: 0.3 }).panelSplit).toBe(0.3)
    expect(mergeConfig({ panelSplit: 7 }).panelSplit).toBe(0.85)
    expect(mergeConfig({ panelSplit: 'wide' as never }).panelSplit).toBe(0.5)
  })

  it('previews while dragging and saves only the committed share', () => {
    store.setPanelSplit(0.3)
    expect(store.get().config.panelSplit).toBe(0.3)
    expect(saveConfig).not.toHaveBeenCalled()
    store.setPanelSplit(0.01, true)
    expect(store.get().config.panelSplit).toBe(0.15)
    expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ panelSplit: 0.15 })
  })

  it('goes back to 50:50 with the equalPanels action, saved', () => {
    store.setPanelSplit(0.7)
    store.dispatch('equalPanels')
    expect(store.get().config.panelSplit).toBe(0.5)
    expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ panelSplit: 0.5 })
  })

  it('gives the share that puts the splitter under the pointer, where it was grabbed', () => {
    const width = 1000 + PANEL_SPLITTER
    // Grabbed 2px inside the splitter, with the panels starting at x = 10.
    expect(panelShare(10 + 500 + 2, 2, 10, width)).toBe(0.5)
    expect(panelShare(10 + 300 + 2, 2, 10, width)).toBe(0.3)
    expect(panelShare(50, 0, 0, 0)).toBe(0.5)
  })

  it('leaves out Attr, then Date, then Size in a narrow panel, never Ext', () => {
    const git = { name: 'Git', width: 2, align: 'left' } as const
    const at = (width: number, hide = '', plugins = 0): string => narrowColumns(panelColumns(undefined, plugins ? [git] : [], hide), 13, true, 16, width)
    expect(at(0)).toBe('')
    expect(at(600)).toBe('')
    expect(at(500)).toBe('a')
    expect(at(360)).toBe('at')
    expect(at(180)).toBe('ats')
    // Only what is left to leave out; a plugin column's gap counts.
    expect(at(600, 'e')).toBe('')
    expect(at(180, 'st')).toBe('a')
    expect(at(530)).toBe('')
    expect(at(530, '', 1)).toBe('a')
  })
})
