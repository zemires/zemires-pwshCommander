// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { ColumnLayout } from '@shared/columns'
import type { PluginColumn } from '@shared/protocol'
import { layoutKey, panelColumns, withoutColumns } from './columns'
import { columnTracks, listMetrics, narrowColumns } from './layout'

const plugin = (name: string, width = 4): PluginColumn => ({ name, width, align: 'left' })
const ids = (layout: ColumnLayout | undefined, extra: PluginColumn[] = [], hide = ''): string => panelColumns(layout, extra, hide).map((c) => c.id).join(' ')
const tracks = (layout: ColumnLayout | undefined, extra: PluginColumn[] = [], width?: number): string =>
  columnTracks(panelColumns(layout, extra), 10, false, 16, width)

describe('column layouts (#198)', () => {
  it('has one key per provider, one per plugin drive, and FileSystem for archives', () => {
    expect(layoutKey({ provider: 'FileSystem', pcDrive: null })).toBe('FileSystem')
    expect(layoutKey({ provider: 'Archive', pcDrive: null })).toBe('FileSystem')
    expect(layoutKey({ provider: 'S3', pcDrive: null })).toBe('S3')
    expect(layoutKey({ provider: 'PcScript', pcDrive: { name: 'Proc', ops: [], refresh: 0 } })).toBe('PcScript:Proc')
  })

  it('without a layout keeps the default order, plugin columns after Ext', () => {
    expect(ids(undefined)).toBe('name ext size time attr')
    expect(ids(undefined, [plugin('Git'), plugin('CPU')])).toBe('name ext plugin:Git plugin:CPU size time attr')
    expect(ids(undefined, [plugin('Git')], 'ea')).toBe('name plugin:Git size time')
  })

  it('follows the stored order, with Name first and hidden columns left out', () => {
    expect(ids([{ id: 'time' }, { id: 'name' }, { id: 'ext', hidden: true }, { id: 'size' }, { id: 'attr' }])).toBe('name time size attr')
  })

  it('puts columns the layout does not have at their default place', () => {
    // Never placed: after Ext, in the plugins' own order, also when another plugin column was moved away.
    const moved: ColumnLayout = [{ id: 'name' }, { id: 'ext' }, { id: 'size' }, { id: 'time' }, { id: 'attr' }, { id: 'plugin:A' }]
    expect(ids(moved, [plugin('A'), plugin('B'), plugin('C')])).toBe('name ext plugin:B plugin:C size time attr plugin:A')
    // A layout written by hand with only some columns.
    expect(ids([{ id: 'attr' }, { id: 'ext' }])).toBe('name attr ext size time')
  })

  it('skips stored columns this folder does not have', () => {
    expect(ids([{ id: 'name' }, { id: 'plugin:Git', width: 9 }, { id: 'ext' }])).toBe('name ext size time attr')
  })

  it('finds a plugin column’s cells by its place in the listing', () => {
    const cols = panelColumns([{ id: 'plugin:B' }], [plugin('A'), plugin('B')])
    expect(cols.map((c) => [c.id, c.plugin])).toEqual([['name', -1], ['ext', -1], ['plugin:A', 0], ['plugin:B', 1], ['size', -1], ['time', -1], ['attr', -1]])
  })

  it('keeps the list itself when nothing is left out', () => {
    const cols = panelColumns(undefined, [])
    expect(withoutColumns(cols, '')).toBe(cols)
    expect(withoutColumns(cols, 'ta').map((c) => c.id)).toEqual(['name', 'ext', 'size'])
  })
})

describe('column tracks', () => {
  it('are today’s without a layout', () => {
    expect(tracks(undefined)).toBe(listMetrics(10, false).columns)
    expect(tracks(undefined, [plugin('Git')])).toBe(listMetrics(10, false, [plugin('Git')]).columns)
  })

  it('follow the order and the stored widths, in characters', () => {
    expect(tracks([{ id: 'name' }, { id: 'size', width: 9 }, { id: 'ext' }])).toBe('minmax(0, 1fr) 60px 93px 26px 43px')
    // The user may make a plugin column narrower than its name.
    expect(tracks([{ id: 'plugin:Display name', width: 4 }], [plugin('Display name')])).toContain(' minmax(0, 30px) ')
  })

  it('let a wide Ext give way to the name, as plugin columns do', () => {
    const wide: ColumnLayout = [{ id: 'ext', width: 60 }]
    expect(tracks(wide)).toBe('minmax(min(120px, 40%), 1fr) minmax(0, 366px) 52px 93px 26px')
    expect(Number(/minmax\(0, (\d+)px\)/.exec(tracks(wide, [], 500))?.[1])).toBeLessThan(200)
  })

  it('count a widened column when a panel gets narrow', () => {
    const drop = (layout?: ColumnLayout): string => narrowColumns(panelColumns(layout, []), 13, true, 16, 600)
    expect(drop()).toBe('')
    expect(drop([{ id: 'size', width: 20 }])).toBe('a')
  })
})
