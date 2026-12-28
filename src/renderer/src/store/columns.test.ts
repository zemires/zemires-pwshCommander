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
    right: { ...emptyPanel(), provider: 'PcScript', pcDrive: { name: 'Proc', ops: [], refresh: 0 }, columns: [{ name: 'User', width: 8, align: 'left' }] },
  })
})
afterEach(() => vi.unstubAllGlobals())

it("saves a column's width in the layout of the panel's provider, with every other layout", () => {
  store.setColumnWidth('right', 'plugin:User', 12)
  const { columns } = store.get().config
  expect(Object.keys(columns)).toEqual(['S3', 'PcScript:Proc'])
  expect(columns['PcScript:Proc'].find((c) => c.id === 'plugin:User')).toEqual({ id: 'plugin:User', width: 12 })
  // A patch replaces the setting as a whole.
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ columns })
  store.setColumnWidth('left', 'size', 9)
  expect(Object.keys(store.get().config.columns)).toEqual(['S3', 'PcScript:Proc', 'FileSystem'])
})
