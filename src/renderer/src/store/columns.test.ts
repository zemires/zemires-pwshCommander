// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config'
import { store } from './index'
import { emptyPanel } from './types'

const saveConfig = vi.fn()

beforeEach(() => {
  saveConfig.mockReset().mockResolvedValue(DEFAULT_CONFIG)
  vi.stubGlobal('window', { pc: { saveConfig } })
  store.set({
    config: { ...DEFAULT_CONFIG, columns: { S3: [{ id: 'ext', width: 5 }] } },
    left: { ...emptyPanel(), provider: 'FileSystem' },
    contextMenu: null,
    right: { ...emptyPanel(), provider: 'PcScript', pcDrive: { name: 'Proc', ops: [], refresh: 0 }, columns: [{ name: 'User', width: 8, align: 'left' }] },
  })
})
afterEach(() => vi.unstubAllGlobals())

it("saves a column's width in the layout of the panel's provider, with every other layout", () => {
  store.setColumnWidths('right', [['plugin:User', 12]])
  const { columns } = store.get().config
  expect(Object.keys(columns)).toEqual(['S3', 'PcScript:Proc'])
  expect(columns['PcScript:Proc'].find((c) => c.id === 'plugin:User')).toEqual({ id: 'plugin:User', width: 12 })
  // A patch replaces the setting as a whole.
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ columns })
  store.setColumnWidths('left', [['size', 9]])
  expect(Object.keys(store.get().config.columns)).toEqual(['S3', 'PcScript:Proc', 'FileSystem'])
})

it('drops a layout that is back to the defaults, and keeps the others', () => {
  store.moveColumn('left', 'attr', 'name')
  expect(store.get().config.columns.FileSystem.map((c) => c.id)).toEqual(['name', 'attr', 'ext', 'size', 'time'])
  store.moveColumn('left', 'attr', 'time')
  expect(store.get().config.columns).toEqual({ S3: [{ id: 'ext', width: 5 }] })
})

it('has a header menu that shows and hides columns, fits and resets them', () => {
  const fitAll = vi.fn()
  const pick = (label: string): void => {
    store.openColumnMenu('left', 1, 2, fitAll)
    store.state.contextMenu?.items.find((i) => i.label === label)?.run?.()
  }
  store.openColumnMenu('left', 1, 2, fitAll)
  expect(store.state.contextMenu?.items.map((i) => (i.separator ? '-' : i.label + (i.hint ?? '')))).toEqual([
    'Ext✓', 'Size✓', 'Date✓', 'Attr✓', '-', 'Fit all columns', 'Reset widths', 'Reset order',
  ])
  const left = (): unknown => store.get().config.columns.FileSystem
  pick('Attr')
  expect(left()).toContainEqual({ id: 'attr', hidden: true })
  store.openColumnMenu('left', 1, 2, fitAll)
  expect(store.state.contextMenu?.items[3]).toMatchObject({ label: 'Attr', hint: undefined })
  pick('Attr')
  expect(left()).toBeUndefined()
  store.setColumnWidths('left', [['size', 9], ['ext', 6]])
  pick('Reset widths')
  expect(left()).toBeUndefined()
  store.moveColumn('left', 'time', 'name')
  pick('Reset order')
  expect(left()).toBeUndefined()
  pick('Fit all columns')
  expect(fitAll).toHaveBeenCalledOnce()
})
