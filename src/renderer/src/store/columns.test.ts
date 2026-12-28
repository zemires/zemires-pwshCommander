// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config'
import { store } from './index'
import type { ListItem } from '@shared/protocol'
import { emptyPanel, type ListPopup } from './types'

const saveConfig = vi.fn()

beforeEach(() => {
  saveConfig.mockReset().mockResolvedValue(DEFAULT_CONFIG)
  vi.stubGlobal('window', { pc: { saveConfig }, setTimeout: vi.fn() })
  store.set({
    config: { ...DEFAULT_CONFIG, columns: { S3: [{ id: 'ext', width: 5 }] } },
    left: { ...emptyPanel(), provider: 'FileSystem' },
    contextMenu: null,
    dialog: null,
    active: 'left',
    right: { ...emptyPanel(), provider: 'PcScript', pcDrive: { name: 'Proc', ops: [], refresh: 0 }, columns: [{ name: 'User', width: 8, align: 'left' }] },
  })
})
afterEach(() => {
  store.columnFitter.left = null
  vi.unstubAllGlobals()
})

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
  store.columnFitter.left = fitAll
  const pick = (label: string): void => {
    store.openColumnMenu('left', 1, 2)
    store.state.contextMenu?.items.find((i) => i.label === label)?.run?.()
  }
  store.openColumnMenu('left', 1, 2)
  expect(store.state.contextMenu?.items.map((i) => (i.separator ? '-' : i.label + (i.hint ?? '')))).toEqual([
    'Ext✓', 'Size✓', 'Date✓', 'Attr✓', '-', 'Fit all columns', 'Reset widths', 'Reset order', '-', 'Columns…',
  ])
  const left = (): unknown => store.get().config.columns.FileSystem
  pick('Attr')
  expect(left()).toContainEqual({ id: 'attr', hidden: true })
  store.openColumnMenu('left', 1, 2)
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

it('has actions for the dialog, fitting and resetting, for the active panel', () => {
  store.set({ active: 'right' })
  store.dispatch('columnsDialog')
  expect(store.state.dialog).toMatchObject({ kind: 'columns', title: 'Columns: Proc:', target: { setting: 'columns', key: 'PcScript:Proc' }, layout: undefined })
  store.set({ active: 'left', dialog: null })
  store.dispatch('columnsDialog')
  expect(store.state.dialog).toMatchObject({ title: 'Columns: FileSystem', target: { key: 'FileSystem' } })

  const fit = vi.fn()
  store.columnFitter.left = fit
  store.dispatch('fitColumns')
  expect(fit).toHaveBeenCalledOnce()
  // Another view has other columns: a message, nothing changes.
  store.columnFitter.left = null
  store.dispatch('fitColumns')
  expect(saveConfig).not.toHaveBeenCalled()

  store.moveColumn('left', 'time', 'name')
  store.setColumnWidths('left', [['size', 9]])
  store.dispatch('resetColumns')
  expect(store.get().config.columns).toEqual({ S3: [{ id: 'ext', width: 5 }] })
})

it('saves the dialog under the provider it was opened for, also when the panel has gone elsewhere', () => {
  const target = store.columnTarget('left')
  const { left } = store.state
  store.set({ left: { ...left, provider: 'Registry' } })
  store.saveColumns(target, [{ id: 'name' }, { id: 'ext', hidden: true }, { id: 'size' }, { id: 'time' }, { id: 'attr' }])
  expect(Object.keys(store.get().config.columns)).toEqual(['S3', 'FileSystem'])
})

describe('the format view and the list popup', () => {
  const format = {
    view: 'children',
    type: 'System.IO.DirectoryInfo',
    columns: [
      { label: 'Mode', width: 7, align: 'left' as const },
      { label: 'Length', width: 14, align: 'right' as const },
      { label: 'Name', width: 0, align: 'left' as const },
    ],
  }
  const KEY = 'FileSystem|System.IO.FileSystemInfo'
  const item = (p: string): ListItem => ({ n: p.split('\\').pop() ?? '', p, d: false, s: 1, m: 0, a: '' })
  const openList = (patch: Partial<ListPopup> = {}): void =>
    store.set({ list: { title: 'x', provider: 'FileSystem', items: [item('C:\\a\\1'), item('C:\\b\\2')], format, cursor: 0, selected: new Set(), actions: new Map(), ...patch } as ListPopup })
  beforeEach(() => store.set({ left: { ...store.state.left, view: 'format', format } }))
  afterEach(() => {
    store.columnFitter.list = null
    store.set({ list: null })
  })

  it('have layouts of their own, by provider and type', () => {
    store.setColumnWidths('left', [['fmt:Length', 9]])
    const { formatColumns, columns } = store.get().config
    expect(formatColumns).toEqual({ [KEY]: [{ id: 'fmt:Mode' }, { id: 'fmt:Length', width: 9 }, { id: 'fmt:Name' }] })
    expect(Object.keys(columns)).toEqual(['S3'])
    expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ formatColumns })
    // The popup shares it.
    openList()
    expect(store.columnTarget('list')).toMatchObject({ setting: 'formatColumns', key: KEY })
    store.moveColumn('list', 'fmt:Name', '')
    expect(store.get().config.formatColumns[KEY].map((c) => c.id)).toEqual(['fmt:Name', 'fmt:Mode', 'fmt:Length'])
    store.dispatch('resetColumns')
    expect(store.get().config.formatColumns).toEqual({})
  })

  it('have the header menu, without the column that holds the names', () => {
    store.openColumnMenu('left', 1, 2)
    expect(store.state.contextMenu?.items.map((i) => (i.separator ? '-' : i.label + (i.hint ?? '')))).toEqual([
      'Mode✓', 'Length✓', '-', 'Fit all columns', 'Reset widths', 'Reset order', '-', 'Columns…',
    ])
    store.state.contextMenu?.items[0].run?.()
    expect(store.get().config.formatColumns[KEY]).toContainEqual({ id: 'fmt:Mode', hidden: true })
  })

  it('open the dialog, fit and reset with the same actions', () => {
    store.dispatch('columnsDialog')
    expect(store.state.dialog).toMatchObject({ kind: 'columns', title: 'Columns: DirectoryInfo (format view)', target: { key: KEY } })
    store.set({ dialog: null })
    openList({ format: null })
    const fit = vi.fn()
    store.columnFitter.list = fit
    expect(store.listAction('fitColumns')).toBe(true)
    expect(fit).toHaveBeenCalledOnce()
    expect(store.listAction('columnsDialog')).toBe(true)
    expect(store.state.dialog).toMatchObject({ title: 'Columns: list', target: { key: 'FileSystem|' } })
    store.setColumnWidths('list', [['fmt:Name', 30]])
    expect(store.listAction('resetColumns')).toBe(true)
    expect(store.get().config.formatColumns).toEqual({})
  })

  it('follow the list view’s layout where the folder has no format view', () => {
    store.set({ left: { ...store.state.left, format: null } })
    expect(store.columnTarget('left')).toMatchObject({ setting: 'columns', key: 'FileSystem' })
  })
})
