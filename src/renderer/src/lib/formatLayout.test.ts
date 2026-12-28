// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { ColumnLayout } from '@shared/columns'
import type { FormatColumn } from '@shared/protocol'
import { formatModel, listViewModel } from './columnModel'
import { formatGrip, formatIds, formatKey, shownFormatColumns, withFolder } from './formatLayout'

const col = (label: string, width: number): FormatColumn => ({ label, width, align: 'left' })
/** Files: Name takes the rest. */
const files = [col('Mode', 7), col('LastWriteTime', 26), col('Length', 14), col('Name', 0)]
/** No column without a width: the last one takes the rest. */
const services = [col('Status', 8), col('Name', 18), col('DisplayName', 38)]
const show = (cols: FormatColumn[], layout?: ColumnLayout, keep = 0, folder = false): string =>
  shownFormatColumns(cols, layout, keep, folder).map((c) => `${c.label}:${c.width}`).join(' ')

describe('format view layouts (#198)', () => {
  it('has a key per provider and type, one for files and folders', () => {
    expect(formatKey('Registry', 'Microsoft.Win32.RegistryKey')).toBe('Registry|Microsoft.Win32.RegistryKey')
    // A folder's first item decides the type: with and without subfolders it is the same view.
    expect(formatKey('FileSystem', 'System.IO.DirectoryInfo')).toBe(formatKey('FileSystem', 'System.IO.FileInfo'))
    expect(formatKey('', 'x'.repeat(300))).toHaveLength(200)
  })

  it('tells columns apart by label, repeated ones by number', () => {
    expect(formatIds([col('A', 1), col('B', 1), col('A', 1), col('', 1), col('a\nb', 1)])).toEqual(['fmt:A', 'fmt:B', 'fmt:A#2', 'fmt:?', 'fmt:a b'])
    expect(formatIds([col('A', 1), col('A#2', 1), col('A', 1)])).toEqual(['fmt:A', 'fmt:A#2', 'fmt:A#3'])
    expect(formatIds([col('x'.repeat(300), 1), col('x'.repeat(300), 1)]).every((id) => id.length <= 200)).toBe(true)
  })

  it('has the format data’s widths without a layout; 0 takes the rest, else the last', () => {
    expect(show(files)).toBe('Mode:7 LastWriteTime:26 Length:14 Name:0')
    expect(show(services)).toBe('Status:8 Name:18 DisplayName:0')
    // The popup's Folder takes the rest, so the last column keeps its own width.
    expect(show(services, undefined, 1, true)).toBe('Status:8 Name:18 DisplayName:38')
  })

  it('follows the stored order and widths, and finds each column’s cells', () => {
    const layout: ColumnLayout = [{ id: 'fmt:Name' }, { id: 'fmt:Length', width: 9 }, { id: 'fmt:Gone', width: 5 }]
    // Mode goes to the front and LastWriteTime after it, their default places.
    expect(show(files, layout, 3)).toBe('Mode:7 LastWriteTime:26 Name:0 Length:9')
    expect(shownFormatColumns(files, layout, 3, false).map((c) => c.index)).toEqual([0, 1, 3, 2])
  })

  it('always has a column that takes the rest', () => {
    // Moved to the front, DisplayName still does.
    expect(show(services, [{ id: 'fmt:DisplayName' }, { id: 'fmt:Status' }], 1)).toBe('DisplayName:0 Status:8 Name:18')
    // A width set where another one did (the popup's Folder) does not count where it is the only one.
    expect(show(files, [{ id: 'fmt:Name', width: 30 }], 3)).toContain('Name:0')
    expect(show(files, [{ id: 'fmt:Name', width: 30 }], 3, true)).toContain('Name:30')
    // Hidden: the last of the others.
    expect(show(services, [{ id: 'fmt:DisplayName', hidden: true }], 1)).toBe('Status:8 Name:0')
  })

  it('never hides the names', () => {
    expect(show(files, formatIds(files).map((id) => ({ id, hidden: true })), 3)).toBe('Name:0')
  })

  it('has the grip on the side that faces the column taking the rest', () => {
    const grips = (cols: ReturnType<typeof shownFormatColumns>): string => cols.map((c) => formatGrip(cols, c) ?? '-').join(' ')
    expect(grips(shownFormatColumns(files, undefined, 3, false))).toBe('right right right -')
    expect(grips(shownFormatColumns(files, [{ id: 'fmt:Name' }, { id: 'fmt:Mode' }, { id: 'fmt:LastWriteTime' }], 3, false))).toBe('- left left left')
    // Name and Folder share the rest: Name can be resized, Folder cannot.
    expect(grips(withFolder(shownFormatColumns(files, undefined, 3, true), true))).toBe('right right right right -')
  })
})

describe('the format view’s column model', () => {
  const m = formatModel(files, 3, false)
  const order = (l: ColumnLayout | undefined): string => m.choices(l).map((c) => c.label).join(' ')

  it('lists every column; the names stay shown, the one taking the rest has no width', () => {
    expect(m.choices([{ id: 'fmt:Mode', hidden: true }])).toEqual([
      { id: 'fmt:Mode', label: 'Mode', shown: false, locked: false, rest: false, auto: 'auto (7)' },
      { id: 'fmt:LastWriteTime', label: 'LastWriteTime', shown: true, locked: false, rest: false, auto: 'auto (26)' },
      { id: 'fmt:Length', label: 'Length', shown: true, locked: false, rest: false, auto: 'auto (14)' },
      { id: 'fmt:Name', label: 'Name', shown: true, locked: true, rest: true, auto: 'the rest' },
    ])
    expect(formatModel(files, 3, true).choices(undefined)[3]).toMatchObject({ rest: false, auto: 'the rest' })
  })

  it('moves columns, also to the front, and steps', () => {
    expect(order(m.move(undefined, 'fmt:Name', ''))).toBe('Name Mode LastWriteTime Length')
    expect(order(m.move(undefined, 'fmt:Mode', 'fmt:Length'))).toBe('LastWriteTime Length Mode Name')
    expect(order(m.step(undefined, 'fmt:LastWriteTime', -1))).toBe('LastWriteTime Mode Length Name')
    expect(order(m.step(undefined, 'fmt:Length', -1))).toBe('Mode Length LastWriteTime Name')
    expect(order(m.step(undefined, 'fmt:Length', 1))).toBe('Mode LastWriteTime Name Length')
    expect(m.step(undefined, 'fmt:Mode', -1)).toBeUndefined()
    expect(m.step(undefined, 'fmt:Name', 1)).toBeUndefined()
  })

  it('steps past stored columns this list does not have', () => {
    const stored: ColumnLayout = [{ id: 'fmt:Gone' }, { id: 'fmt:Mode' }, { id: 'fmt:Old' }, { id: 'fmt:LastWriteTime' }]
    expect(order(m.step(stored, 'fmt:LastWriteTime', -1))).toBe('LastWriteTime Mode Length Name')
    expect(m.step(stored, 'fmt:LastWriteTime', -1)).toContainEqual({ id: 'fmt:Gone' })
  })

  it('knows when a layout is back to the defaults', () => {
    const wide = m.width(undefined, 'fmt:Length', 20)
    expect(m.isDefault(wide)).toBe(false)
    expect(m.isDefault(m.resetWidths(wide))).toBe(true)
    const moved = m.move(m.show(undefined, 'fmt:Mode', false), 'fmt:Name', '')
    expect(m.isDefault(m.resetOrder(moved))).toBe(false)
    expect(m.isDefault(m.show(m.resetOrder(moved), 'fmt:Mode', true))).toBe(true)
    expect(m.isDefault([])).toBe(true)
  })

  it('has the list view’s columns in the same shape', () => {
    const p = listViewModel([], 'a')
    expect(p.choices(undefined).map((c) => [c.label, c.auto, c.locked, c.rest])).toEqual([
      ['Ext', 'auto (6)', false, false], ['Size', 'auto (8)', false, false], ['Date', expect.stringMatching(/^auto \(\d+\)$/), false, false],
    ])
  })
})
