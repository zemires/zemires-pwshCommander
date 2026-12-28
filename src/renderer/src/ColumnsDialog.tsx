// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useLayoutEffect, useRef, useState } from 'react'
import { COLUMN_LIMITS, type ColumnLayout } from '@shared/columns'
import { store, type Dialog } from './store'
import { columnChoices, columnStep, panelColumns, parseWidth, showColumn, withColumnWidth } from './lib/columns'
import { dateWidth } from './lib/entries'
import { defaultWidth } from './lib/layout'
import { Mn, accelOf, handleAccel } from './Accel'

type Props = { d: Extract<Dialog, { kind: 'columns' }>; close: () => void }

/** Where the keyboard is: a column's checkbox or its width. */
interface Place {
  id: string
  part: 'show' | 'width'
}

/**
 * "Columns…" (#198): everything the mouse does on the headers, with the keyboard. Up/Down goes from column to column,
 * Alt+Up/Down moves the column, Space shows or hides it. Nothing is saved before OK.
 */
export function ColumnsDialog({ d, close }: Props): React.JSX.Element {
  const [layout, setLayout] = useState<ColumnLayout | undefined>(d.layout)
  // The widths as typed; a column without an entry has the layout's.
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [invalid, setInvalid] = useState<string | null>(null)
  const choices = columnChoices(layout, d.columns, d.hide)
  const [at, setAt] = useState<Place>({ id: choices[0]?.id ?? '', part: 'show' })
  const list = useRef<HTMLDivElement>(null)
  // Set by a move: its row is another element's neighbour now, which takes the focus from it.
  const refocus = useRef<Place | null>(null)

  const focus = (p: Place, select = false): void => {
    const el = list.current?.querySelector<HTMLInputElement>(`[data-id="${CSS.escape(p.id)}"][data-part="${p.part}"]`)
    el?.focus()
    if (select && p.part === 'width') el?.select()
  }
  useLayoutEffect(() => {
    list.current?.querySelector<HTMLInputElement>('input')?.focus()
  }, [])
  useLayoutEffect(() => {
    if (refocus.current) focus(refocus.current)
    refocus.current = null
  }, [layout])

  const widthText = (id: string): string => typed[id] ?? String(layout?.find((c) => c.id === id)?.width ?? '')
  const defaults = new Map(panelColumns(undefined, d.columns).map((c) => [c.id, defaultWidth(c, dateWidth())]))
  const index = choices.findIndex((c) => c.id === at.id)

  const move = (delta: 1 | -1): void => {
    const next = columnStep(layout, d.columns, at.id, delta, d.hide)
    if (!next) return focus(at)
    refocus.current = at
    setLayout(next)
  }
  const reset = (): void => {
    setLayout(undefined)
    setTyped({})
    setInvalid(null)
  }
  const submit = (): void => {
    let result = layout
    for (const { id } of choices) {
      if (typed[id] === undefined) continue
      const width = parseWidth(typed[id])
      if (width === null) {
        setInvalid(id)
        return focus({ id, part: 'width' }, true)
      }
      result = withColumnWidth(result, d.columns, id, width)
    }
    close()
    store.saveColumns(d.key, d.columns, result ?? [])
  }

  return (
    <form
      className="columns"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      onKeyDown={(e) => {
        if (handleAccel(e)) return
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.ctrlKey && !e.shiftKey && list.current?.contains(e.target as Node)) {
          e.preventDefault()
          const delta = e.key === 'ArrowUp' ? -1 : 1
          if (e.altKey) return move(delta)
          const to = choices[index + delta]
          if (to) focus({ id: to.id, part: at.part }, true)
        }
      }}
    >
      <p className="dialog-hint">Name is always first and takes the rest of the width. Widths are in characters; empty: automatic.</p>
      <div ref={list} className="columns-list">
        {choices.map((c) => (
          <div key={c.id} className={`columns-row${c.id === at.id ? ' is-current' : ''}`}>
            <label className="columns-show">
              <input
                type="checkbox"
                className="checkbox"
                data-id={c.id}
                data-part="show"
                checked={c.shown}
                onFocus={() => setAt({ id: c.id, part: 'show' })}
                onChange={(e) => setLayout(showColumn(layout, d.columns, c.id, e.target.checked))}
              />
              <span>{c.label}</span>
            </label>
            <input
              className="input columns-width"
              data-id={c.id}
              data-part="width"
              aria-label={`Width of ${c.label}`}
              aria-invalid={invalid === c.id || undefined}
              title={`${COLUMN_LIMITS.width[0]} to ${COLUMN_LIMITS.width[1]} characters`}
              placeholder={`auto (${defaults.get(c.id) ?? ''})`}
              inputMode="decimal"
              value={widthText(c.id)}
              onFocus={() => setAt({ id: c.id, part: 'width' })}
              onChange={(e) => {
                setTyped({ ...typed, [c.id]: e.target.value })
                if (invalid === c.id) setInvalid(null)
              }}
            />
          </div>
        ))}
      </div>
      {invalid !== null && <p className="columns-error" role="alert">The width must be a number.</p>}
      <div className="dialog-actions">
        <button type="button" className="btn btn-ghost" data-accel={accelOf('Move &up')} disabled={index <= 0} title="Alt+Up" onClick={() => move(-1)}>
          <Mn>Move &up</Mn>
        </button>
        <button type="button" className="btn btn-ghost" data-accel={accelOf('Move &down')} disabled={index < 0 || index === choices.length - 1} title="Alt+Down" onClick={() => move(1)}>
          <Mn>Move &down</Mn>
        </button>
        <button type="button" className="btn btn-ghost" data-accel={accelOf('&Reset')} title="All of these columns shown, in the default order and widths" onClick={reset}>
          <Mn>&Reset</Mn>
        </button>
        <span className="spacer" />
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary">
          OK
        </button>
      </div>
    </form>
  )
}
