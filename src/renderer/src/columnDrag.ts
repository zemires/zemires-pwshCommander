// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { store } from './store'

/** How far a pressed header moves before it is dragged: less is a click (sort). */
const DRAG_START = 4

/** A header being dragged to another place: its column, and where the marker is in the header row (null: no move). */
export interface ColumnDrag {
  id: string
  mark: number | null
}

/**
 * Drags a header to another place among those with a data-col; a marker shows where. Less than DRAG_START px is a
 * click (sort), and Esc cancels (store.cancelDrag). front: what `drop` gets as the column it goes after when it goes
 * before the first of them.
 */
export function startColumnMove(
  ev: React.MouseEvent<HTMLElement>,
  id: string,
  front: string,
  setDrag: React.Dispatch<React.SetStateAction<ColumnDrag | null>>,
  drop: (after: string) => void,
): void {
  ev.preventDefault()
  const header = ev.currentTarget.parentElement
  if (ev.button !== 0 || !header) return
  const startX = ev.clientX
  let dragging = false
  let cancelled = false
  // The column it goes after; undefined: it stays.
  let after: string | undefined
  const move = (e: MouseEvent): void => {
    if (cancelled || (!dragging && Math.abs(e.clientX - startX) < DRAG_START)) return
    if (!dragging) {
      dragging = true
      store.cancelDrag = () => {
        cancelled = true
        store.cancelDrag = null
        setDrag(null)
      }
    }
    const cells = [...header.querySelectorAll<HTMLElement>('[data-col]')].map((el) => ({ id: el.dataset.col ?? '', r: el.getBoundingClientRect() }))
    // It goes before the first column whose middle is right of the pointer.
    const next = cells.findIndex(({ r }) => e.clientX < r.left + r.width / 2)
    const at = next < 0 ? cells.length : next
    const from = cells.findIndex((c) => c.id === id)
    const stays = at === from || at === from + 1
    after = stays ? undefined : at === 0 ? front : cells[at - 1].id
    // In the middle of the gap between two columns (8px).
    const x = at === cells.length ? cells[at - 1].r.right + 4 : cells[at].r.left - 4
    const mark = stays ? null : Math.round(x - header.getBoundingClientRect().left)
    setDrag((d) => (d?.id === id && d.mark === mark ? d : { id, mark }))
  }
  const up = (): void => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    if (!dragging) return
    // Released over its own button, a click would follow: not a sort.
    const swallow = (e: MouseEvent): void => e.stopPropagation()
    window.addEventListener('click', swallow, true)
    setTimeout(() => window.removeEventListener('click', swallow, true))
    if (cancelled) return
    store.cancelDrag = null
    setDrag(null)
    if (after !== undefined) drop(after)
  }
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}
