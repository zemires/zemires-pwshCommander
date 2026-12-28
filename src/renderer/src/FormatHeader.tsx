// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef, useState } from 'react'
import { startColumnMove, type ColumnDrag } from './columnDrag'
import { longestTexts } from './lib/columns'
import { formatGrip, type ShownFormatColumn } from './lib/formatLayout'
import { FORMAT_MIN, formatColumns, widthInChars } from './lib/layout'
import { textWidth } from './lib/textWidth'
import { store, type ColumnPlace } from './store'

interface Props {
  where: ColumnPlace
  columns: readonly ShownFormatColumn[]
  fontSize: number
  /** The icon column's width; null: no icons. */
  icon: number | null
  /** Every text a column shows. */
  texts: (c: ShownFormatColumn) => string[]
}

const sum = (n: readonly number[]): number => n.reduce((a, b) => a + b, 0)

/**
 * The column headers of the PowerShell format view and the list popup (#198): drag an edge to resize, double click it
 * to fit, drag a header to move it, right click for the menu. They do not sort.
 */
export function FormatHeader({ where, columns, fontSize, icon, texts }: Props): React.JSX.Element {
  const header = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<ColumnDrag | null>(null)
  const cellOf = (c: ShownFormatColumn): Element | null => header.current?.querySelector(`[data-cell="${columns.indexOf(c)}"]`) ?? null
  const widthOf = (c: ShownFormatColumn): number => cellOf(c)?.getBoundingClientRect().width ?? 0

  /**
   * Drags the edge that faces a column taking the rest. As in the list view, only --cols changes until the release.
   * No wider than those columns can give: where none has room left, a column only gets narrower.
   */
  const startResize = (ev: React.MouseEvent<HTMLElement>, c: ShownFormatColumn): void => {
    ev.preventDefault()
    ev.stopPropagation()
    const root = ev.currentTarget.closest<HTMLElement>('.panel, .list-popup')
    const grip = formatGrip(columns, c)
    if (ev.button !== 0 || !root || !grip) return
    const startX = ev.clientX
    const start = widthOf(c)
    const at = columns.indexOf(c)
    const rest = columns.filter((x) => x !== c && x.width === 0)
    const room = start + sum(rest.map((x) => Math.max(0, widthOf(x) - FORMAT_MIN * fontSize)))
    // With such columns on both sides each gives its part, so the edge moves by less than the width does.
    const facing = rest.filter((x) => (grip === 'right' ? columns.indexOf(x) > at : columns.indexOf(x) < at)).length
    const factor = (rest.length / facing) * (grip === 'right' ? 1 : -1)
    // None until the mouse moves: a press alone (a double click has two) changes nothing.
    let chars: number | undefined
    const move = (e: MouseEvent): void => {
      if (chars === undefined && e.clientX === startX) return
      const w = widthInChars(Math.max(0, start + (e.clientX - startX) * factor), fontSize, room)
      chars = w
      root.style.setProperty('--cols', formatColumns(columns.map((x) => (x === c ? { width: w } : x)), fontSize, icon))
    }
    const up = (e: MouseEvent): void => {
      move(e)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      if (chars !== undefined) store.setColumnWidths(where, [[c.id, chars]])
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  /** Makes columns as wide as their widest text or header, as far as those taking the rest keep 12em (at most 40%). */
  const fit = (which: readonly ShownFormatColumn[]): void => {
    const el = header.current
    const root = el?.closest('.panel, .list-popup')
    if (!el || !root) return
    const fits = which.map((c) => {
      // A folder's name is stronger than a file's: measured where there is one.
      const nth = `:not(.is-selected) > :nth-child(${columns.indexOf(c) + (icon === null ? 1 : 2)})`
      const cell = root.querySelector(`.row.is-dir${nth}`) ?? root.querySelector(`.row${nth}`) ?? el
      const head = cellOf(c)?.querySelector('.panel-col-label')?.scrollWidth ?? 0
      return { c, now: widthOf(c), want: Math.max(head, textWidth(longestTexts(texts(c)), getComputedStyle(cell), true)) + 2 }
    })
    const rest = columns.filter((c) => c.width === 0 && !which.includes(c))
    let room = Math.max(0, sum(rest.map(widthOf)) - Math.min(12 * fontSize, el.clientWidth * 0.4))
    // Those that get narrower first: they make room for the others.
    fits.sort((a, b) => a.want - a.now - (b.want - b.now))
    const widths = fits.map(({ c, now, want }) => {
      const px = Math.min(want, now + room)
      room += now - px
      return [c.id, widthInChars(px, fontSize, px)] as const
    })
    if (widths.length > 0) store.setColumnWidths(where, widths)
  }

  // For the header menu and the fitColumns action, with what the view shows now.
  useEffect(() => {
    store.columnFitter[where] = () => fit(columns.filter((c) => c.width > 0))
  })
  useEffect(
    () => () => {
      store.columnFitter[where] = null
    },
    [where],
  )

  return (
    <div
      ref={header}
      className="panel-cols"
      onContextMenu={(ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        // Not in the middle of a drag.
        if (!store.cancelDrag) store.openColumnMenu(where, ev.clientX, ev.clientY)
      }}
    >
      {drag?.mark != null && <span className="panel-col-mark" style={{ left: drag.mark }} />}
      {icon !== null && <span />}
      {columns.map((c, i) => {
        const grip = formatGrip(columns, c)
        const own = c.index >= 0
        return (
          <div
            key={c.id}
            data-cell={i}
            data-col={own ? c.id : undefined}
            className={`panel-col-cell${drag?.id === c.id ? ' is-dragged' : ''}`}
            onMouseDown={own ? (ev) => startColumnMove(ev, c.id, '', setDrag, (after) => store.moveColumn(where, c.id, after)) : undefined}
          >
            <span className={`panel-col fmt-col a-${c.align}`} title={c.label}>
              <span className="panel-col-label">{c.label}</span>
            </span>
            {own && grip && (
              <span
                className={`panel-col-grip${grip === 'right' ? ' is-right' : ''}`}
                title="Drag to resize, double click to fit"
                onMouseDown={(ev) => startResize(ev, c)}
                onDoubleClick={() => fit([c])}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}
