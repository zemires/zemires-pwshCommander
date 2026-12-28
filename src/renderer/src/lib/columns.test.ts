// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { ColumnLayout } from '@shared/columns'
import type { PluginColumn } from '@shared/protocol'
import type { Entry } from '@shared/protocol'
import { columnChoices, columnStep, columnTexts, layoutKey, panelColumns, parseWidth, resetColumnOrder, resetColumnWidths, showColumn, withColumnAfter, withColumnWidth, withoutColumns } from './columns'
import { UP } from './entries'
import { columnRoom, columnTracks, defaultWidth, draggedWidth, listMetrics, narrowColumns, widthInChars } from './layout'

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

describe('resizing a column', () => {
  it('saves the whole order, so nothing moves', () => {
    const layout = withColumnWidth(undefined, [plugin('Git')], 'size', 9)
    expect(layout).toEqual([{ id: 'name' }, { id: 'ext' }, { id: 'plugin:Git' }, { id: 'size', width: 9 }, { id: 'time' }, { id: 'attr' }])
    expect(ids(layout, [plugin('Git')])).toBe(ids(undefined, [plugin('Git')]))
  })

  it('keeps hidden columns, and those this folder does not have', () => {
    const stored: ColumnLayout = [{ id: 'name' }, { id: 'attr', hidden: true }, { id: 'plugin:Git', width: 7 }, { id: 'ext' }, { id: 'size' }, { id: 'time' }]
    expect(withColumnWidth(stored, [], 'ext', 6)).toEqual([
      { id: 'name' },
      { id: 'attr', hidden: true },
      { id: 'plugin:Git', width: 7 },
      { id: 'ext', width: 6 },
      { id: 'size' },
      { id: 'time' },
    ])
  })

  it('turns px into characters and back within a pixel, between 2 characters and the room', () => {
    for (const px of [30, 61, 137]) {
      const layout: ColumnLayout = [{ id: 'ext' }, { id: 'size', width: widthInChars(px, 13, 500) }]
      const track = columnTracks(panelColumns(layout, []), 13, false).split(' ').at(-3)
      expect(track).toBe(`${px}px`)
    }
    expect(widthInChars(1, 13, 500)).toBe(2)
    expect(widthInChars(9999, 10, 9999)).toBe(120)
    expect(widthInChars(400, 10, 60)).toBe(9)
  })

  it('follows the pointer where columns are squeezed, and stores the full width', () => {
    const extra = [plugin('A', 20), plugin('B', 30)]
    const cols = panelColumns(undefined, extra)
    const shown = (layout: ColumnLayout | undefined): number[] =>
      [...columnTracks(panelColumns(layout, extra), 13, true, 16, 600).matchAll(/minmax\(0, (\d+)px\)/g)].map((m) => Number(m[1]))
    const [a, b] = shown(undefined)
    expect(a).toBeLessThan(21 * 13 * 0.6)
    // Where it is: about its own width, not the squeezed one.
    expect(draggedWidth(cols, 'plugin:A', a, 13, true, 16, 600)).toBeGreaterThan(19)
    // 10px narrower: the column is, and the other one gets the room.
    const after = shown(withColumnWidth(undefined, extra, 'plugin:A', draggedWidth(cols, 'plugin:A', a - 10, 13, true, 16, 600)))
    expect(Math.abs(after[0] - (a - 10))).toBeLessThanOrEqual(1)
    expect(after[1]).toBeGreaterThan(b)
    // A column that does not give way is as wide as it is dragged.
    expect(draggedWidth(cols, 'size', 78, 13, true, 16, 600)).toBe(9)
  })

  it('leaves the name its minimum: at the most room no column is left out', () => {
    for (const extra of [[], [plugin('Git')]]) {
      const cols = panelColumns(undefined, extra)
      const room = columnRoom(cols, 'size', 13, true, 16, 700)
      const at = (px: number): string =>
        narrowColumns(panelColumns(withColumnWidth(undefined, extra, 'size', widthInChars(px, 13, px)), extra), 13, true, 16, 700)
      expect(room).toBeGreaterThan(68)
      expect(at(room)).toBe('')
    }
  })
})

describe('moving, hiding and resetting columns', () => {
  const git = [plugin('Git')]

  it('moves a column after another one, Name included', () => {
    expect(ids(withColumnAfter(undefined, git, 'time', 'name'), git)).toBe('name time ext plugin:Git size attr')
    expect(ids(withColumnAfter(undefined, git, 'ext', 'attr'), git)).toBe('name plugin:Git size time attr ext')
    // Nothing goes before Name, and Name does not move.
    expect(ids(withColumnAfter(undefined, git, 'name', 'size'), git)).toBe('name ext plugin:Git size time attr')
  })

  it('keeps widths, hidden columns and those this folder does not have', () => {
    const stored: ColumnLayout = [{ id: 'name' }, { id: 'ext', width: 7 }, { id: 'plugin:Git', width: 3 }, { id: 'size', hidden: true }, { id: 'time' }, { id: 'attr' }]
    expect(withColumnAfter(stored, [], 'ext', 'time')).toEqual([stored[0], stored[2], stored[3], stored[4], stored[1], stored[5]])
  })

  it('hides a column and shows it again at its place, with its width', () => {
    const wide = withColumnWidth(undefined, [], 'size', 9)
    const hidden = showColumn(wide, [], 'size', false)
    expect(ids(hidden)).toBe('name ext time attr')
    expect(showColumn(hidden, [], 'size', true)).toEqual(wide)
    expect(ids(showColumn(undefined, [], 'name', false))).toBe('name ext size time attr')
  })

  it('resets the widths or the order, each alone', () => {
    const stored: ColumnLayout = [{ id: 'name' }, { id: 'attr', width: 4 }, { id: 'plugin:Gone', width: 3 }, { id: 'time', hidden: true }, { id: 'ext' }, { id: 'plugin:Git' }, { id: 'size' }]
    expect(resetColumnWidths(stored, git)).toEqual(stored.map((c) => (c.hidden ? { id: c.id, hidden: true } : { id: c.id })))
    expect(resetColumnOrder(stored, git)).toEqual([
      { id: 'name' },
      { id: 'ext' },
      { id: 'plugin:Git' },
      { id: 'plugin:Gone', width: 3 },
      { id: 'size' },
      { id: 'time', hidden: true },
      { id: 'attr', width: 4 },
    ])
  })

  it('offers the folder’s columns after Name, in their order, without the empty ones', () => {
    const stored: ColumnLayout = [{ id: 'name' }, { id: 'size', hidden: true }, { id: 'plugin:Gone' }, { id: 'ext' }]
    expect(columnChoices(stored, git, 'a')).toEqual([
      { id: 'size', label: 'Size', shown: false },
      { id: 'time', label: 'Date', shown: true },
      { id: 'ext', label: 'Ext', shown: true },
      { id: 'plugin:Git', label: 'Git', shown: true },
    ])
  })
})

describe('the columns dialog', () => {
  const git = [plugin('Git')]

  it('moves a column one place among those it lists', () => {
    expect(ids(columnStep(undefined, git, 'size', -1), git)).toBe('name ext size plugin:Git time attr')
    expect(ids(columnStep(undefined, git, 'size', 1), git)).toBe('name ext plugin:Git time size attr')
    expect(ids(columnStep(undefined, git, 'plugin:Git', -1), git)).toBe('name plugin:Git ext size time attr')
    // At either end there is nowhere to go.
    expect(columnStep(undefined, git, 'ext', -1)).toBeUndefined()
    expect(columnStep(undefined, git, 'attr', 1)).toBeUndefined()
    // Past what is not listed (nothing here fills Size).
    expect(ids(columnStep(undefined, [], 'time', -1, 's'))).toBe('name time ext size attr')
  })

  it('reads a width: empty is the default, else a number within the limits', () => {
    expect(['', '  ', '12', '7.5', '7,5', '1', '999'].map(parseWidth)).toEqual([undefined, undefined, 12, 7.5, 7.5, 2, 120])
    for (const bad of ['x', '5em', '-', '1.2.3', 'Infinity']) expect(parseWidth(bad)).toBeNull()
  })

  it('clears a width again', () => {
    expect(withColumnWidth(withColumnWidth(undefined, [], 'size', 9), [], 'size', undefined)[2]).toEqual({ id: 'size' })
  })

  it('knows the default widths in characters', () => {
    const cols = panelColumns(undefined, [plugin('Display name', 4)])
    expect(cols.slice(1).map((c) => defaultWidth(c, 16))).toEqual([6, 12, 8, 14, 3])
    expect(defaultWidth({ ...cols[1], width: 30 }, 16)).toBe(6)
  })
})

describe('the texts a column is fitted to', () => {
  const file: Entry = { n: 'a.txt', d: false, s: 2048, m: 0, a: 'ra', c: ['M '] }
  const dir: Entry = { n: 'd.x', d: true, s: -1, m: 0, a: '' }
  const entries = [UP, file, dir, { ...file, n: 'b.txt' }]
  const of = (id: string, extra: PluginColumn[] = []): string[] => {
    const c = panelColumns(undefined, extra).find((x) => x.id === id)
    return c ? columnTexts(c, entries, () => undefined) : []
  }

  it('are the cells, each once, without the up row', () => {
    expect(of('ext')).toEqual(['txt'])
    expect(of('size')).toEqual(['2.0 k', '<DIR>'])
    expect(of('attr')).toEqual(['r'])
    expect(of('plugin:Git', [plugin('Git')])).toEqual(['M '])
  })

  it('have a folder’s size once it is calculated', () => {
    const size = panelColumns(undefined, []).find((c) => c.id === 'size')!
    expect(columnTexts(size, [dir], () => 5 * 1024 * 1024)).toEqual(['5.0 M'])
    expect(columnTexts(size, [dir], () => null)).toEqual(['…'])
  })

  it('are only the longest in a large folder', () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({ ...file, n: `x.${'e'.repeat(i % 1000)}` }))
    const texts = columnTexts(panelColumns(undefined, [])[1], many, () => undefined)
    expect(texts).toHaveLength(300)
    expect(texts[0]).toHaveLength(999)
  })
})
