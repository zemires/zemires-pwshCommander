// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// What the header menu, the "Columns…" dialog and the store do with a column layout (#198), the same for the list
// view (lib/columns.ts) and for the format view and the list popup (lib/formatLayout.ts).

import type { ColumnId, ColumnLayout } from '@shared/columns'
import type { FormatColumn, PluginColumn } from '@shared/protocol'
import { columnChoices, columnStep, isDefaultLayout, panelColumns, resetColumnOrder, resetColumnWidths, showColumn, withColumnAfter, withColumnWidth } from './columns'
import { dateWidth } from './entries'
import { formatIds, shownFormatColumns, wholeFormatLayout } from './formatLayout'
import { defaultWidth } from './layout'

type Layout = ColumnLayout | undefined

export interface ColumnChoice {
  id: ColumnId
  label: string
  shown: boolean
  /** Holds the names: cannot be hidden. */
  locked: boolean
  /** The only one that takes the rest of the width: a width has no effect. */
  rest: boolean
  /** What it has without a width, for the empty field. */
  auto: string
}

export interface ColumnModel {
  hint: string
  choices(layout: Layout): ColumnChoice[]
  /** undefined: back to the default. */
  width(layout: Layout, id: ColumnId, width: number | undefined): ColumnLayout
  /** Right after another column; the front: 'name' in the list view, '' elsewhere. */
  move(layout: Layout, id: ColumnId, after: ColumnId): ColumnLayout
  /** One place on among the choices; undefined: it is at the end. */
  step(layout: Layout, id: ColumnId, delta: 1 | -1): Layout
  show(layout: Layout, id: ColumnId, shown: boolean): ColumnLayout
  resetWidths(layout: Layout): ColumnLayout
  resetOrder(layout: Layout): ColumnLayout
  isDefault(layout: ColumnLayout): boolean
}

/** Where a layout is stored, and what its columns are. */
export interface ColumnTarget {
  setting: 'columns' | 'formatColumns'
  key: string
  title: string
  model: ColumnModel
}

/** The list view's columns. extra: the folder's plugin columns; hide: the built-in ones nothing there fills. */
export function listViewModel(extra: readonly PluginColumn[], hide: string): ColumnModel {
  return {
    hint: 'Name is always first and takes the rest of the width. Widths are in characters; empty: automatic.',
    choices: (l) => {
      const auto = new Map(panelColumns(undefined, extra).map((c) => [c.id, `auto (${defaultWidth(c, dateWidth())})`]))
      return columnChoices(l, extra, hide).map((c) => ({ ...c, locked: false, rest: false, auto: auto.get(c.id) ?? 'auto' }))
    },
    width: (l, id, width) => withColumnWidth(l, extra, id, width),
    move: (l, id, after) => withColumnAfter(l, extra, id, after),
    step: (l, id, delta) => columnStep(l, extra, id, delta, hide),
    show: (l, id, shown) => showColumn(l, extra, id, shown),
    resetWidths: (l) => resetColumnWidths(l, extra),
    resetOrder: (l) => resetColumnOrder(l, extra),
    isDefault: (l) => isDefaultLayout(l, extra),
  }
}

/** The format view's or the list popup's columns; keep, folder: as in shownFormatColumns. */
export function formatModel(cols: readonly FormatColumn[], keep: number, folder: boolean): ColumnModel {
  const ids = formatIds(cols)
  const whole = (l: Layout): ColumnLayout => wholeFormatLayout(l, ids)
  const own = (l: Layout): string[] => whole(l).flatMap((c) => (ids.includes(c.id) ? [c.id] : []))
  const move = (l: Layout, id: ColumnId, after: ColumnId): ColumnLayout => {
    const all = whole(l)
    const moved = all.find((c) => c.id === id)
    if (!moved || id === after) return all
    const others = all.filter((c) => c !== moved)
    return after === '' ? [moved, ...others] : others.flatMap((c) => (c.id === after ? [c, moved] : [c]))
  }
  const resetOrder = (l: Layout): ColumnLayout => {
    const all = whole(l)
    return [...ids, ...all.map((c) => c.id).filter((id) => !ids.includes(id))].flatMap((id) => all.find((c) => c.id === id) ?? [])
  }
  return {
    hint: 'Widths are in characters; empty: automatic. One column takes the rest of the width.',
    choices: (l) => {
      const rest = shownFormatColumns(cols, l, keep, folder).filter((c) => c.width === 0)
      return whole(l).flatMap(({ id, hidden }) => {
        const i = ids.indexOf(id)
        if (i < 0) return []
        const takes = rest.some((c) => c.id === id)
        return [{
          id,
          label: cols[i].label,
          shown: !hidden || i === keep,
          locked: i === keep,
          rest: takes && rest.length === 1 && !folder,
          auto: takes || cols[i].width <= 0 ? 'the rest' : `auto (${cols[i].width})`,
        }]
      })
    },
    width: (l, id, width) =>
      whole(l).map((c) => {
        if (c.id !== id) return c
        const { width: _old, ...entry } = c
        return width === undefined ? entry : { ...entry, width }
      }),
    move,
    step: (l, id, delta) => {
      const order = ['', ...own(l)]
      const i = order.indexOf(id)
      const after = delta === 1 ? order[i + 1] : order[i - 2]
      return i < 1 || after === undefined ? undefined : move(l, id, after)
    },
    show: (l, id, shown) =>
      whole(l).map((c) => {
        if (c.id !== id) return c
        const { hidden: _old, ...entry } = c
        return shown || ids.indexOf(id) === keep ? entry : { ...entry, hidden: true }
      }),
    resetWidths: (l) => whole(l).map(({ width: _old, ...entry }) => entry),
    resetOrder,
    isDefault: (l) => {
      const order = resetOrder(l)
      return l.every((c, i) => c.width === undefined && !c.hidden && c.id === order[i].id)
    },
  }
}
