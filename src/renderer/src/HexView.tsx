// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The F3 viewer's hex mode (#164): offset | 16 bytes | their characters, read in blocks through the bridge's
// readRange op, so a file of any size opens at once. A byte cursor (arrows, PgUp/PgDn, Home/End, Ctrl+Home/End,
// a click; Shift extends a selection), Ctrl+G to go to an offset, Ctrl+C / Ctrl+Shift+C copy the selection as hex
// or characters, and a status line with the values at the cursor. Keys it does not take go on to the viewer.
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  BLOCK,
  BlockCache,
  byteChar,
  byteHex,
  charString,
  clampOffset,
  firstRowAt,
  fromBase64,
  hexOffset,
  hexString,
  moveCursor,
  offsetDigits,
  parseOffset,
  RANGE_MAX,
  ROW,
  ROW_PX,
  rowCount,
  scrollHeight,
  scrollTopFor,
  startSize,
  toBase64,
  valuesAt,
  type FetchRange,
  type HexMove,
  type HexQuery,
} from './lib/hex'
import { formatBytes } from './lib/entries'
import type { BridgeOps } from '@shared/protocol'

/** The most bytes Ctrl+C copies. */
const COPY_MAX = 1024 * 1024

const KEY_MOVES: Record<string, [HexMove, HexMove?]> = {
  ArrowLeft: ['left'],
  ArrowRight: ['right'],
  ArrowUp: ['up'],
  ArrowDown: ['down'],
  PageUp: ['pageUp'],
  PageDown: ['pageDown'],
  // [without Ctrl, with Ctrl]
  Home: ['home', 'start'],
  End: ['end', 'finish'],
}

/** A find step the viewer's find box asks for (#165): a new `seq` each time (Enter, F3, the arrows). */
export interface HexFindStep {
  query: HexQuery
  dir: 1 | -1
  seq: number
}

/** The bridge's findBytes for the viewed file. */
export type FindBytes = (args: Omit<BridgeOps['findBytes']['args'], 'path'>) => Promise<BridgeOps['findBytes']['reply']>

export function HexView({
  fetch,
  size: initialSize,
  zoom = 1,
  flash,
  findBytes,
  findStep,
}: {
  /** The bridge's readRange for the viewed file. */
  fetch: FetchRange
  /** The file's size as known when it opened; the first read gives the current one. */
  size: number
  /** The viewer's zoom: rows and text grow with it. */
  zoom?: number
  /** A short message in the status line (copied, not found…). */
  flash?: (text: string) => void
  findBytes?: FindBytes
  /** The latest find step; each new one searches from the cursor (or the selected match). */
  findStep?: HexFindStep | null
}): React.JSX.Element {
  const rowPx = Math.max(6, Math.round(ROW_PX * zoom))
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const cache = useMemo(() => new BlockCache(fetch, redraw, startSize(initialSize)), [fetch, initialSize])
  useEffect(() => () => cache.dispose(), [cache])
  const size = cache.size
  const rows = rowCount(size)
  const digits = offsetDigits(size)

  const box = useRef<HTMLDivElement>(null)
  const [viewPx, setViewPx] = useState(400)
  const [scrollTop, setScrollTop] = useState(0)
  const [cursor, setCursor] = useState(0)
  // The selection's other end; null: no selection (the cursor byte alone).
  const [anchor, setAnchor] = useState<number | null>(null)
  const [goTo, setGoTo] = useState<string | null>(null)
  const [message, setMessage] = useState('')

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setViewPx(el.clientHeight))
    ro.observe(el)
    setViewPx(el.clientHeight)
    el.focus()
    return () => ro.disconnect()
  }, [])

  const viewRows = Math.max(1, Math.floor(viewPx / rowPx))
  const { first, shift } = firstRowAt(scrollTop, rows, viewPx, rowPx)
  const shown = Math.min(rows - first, viewRows + 2)

  // The blocks in view (and the cursor's) are read; a block more ahead and behind, so scrolling finds them there.
  useEffect(() => {
    cache.want(first * ROW, (first + shown) * ROW)
    cache.want(cursor, cursor + 4)
    cache.want(Math.max(0, first * ROW - BLOCK), (first + shown) * ROW + BLOCK)
  })

  /** Scrolls so the cursor's row shows. */
  const reveal = (at: number): void => {
    const row = Math.floor(at / ROW)
    const el = box.current
    if (!el) return
    if (row < first) el.scrollTop = scrollTopFor(row, rows, viewPx, rowPx)
    else if (row >= first + viewRows) el.scrollTop = scrollTopFor(row - viewRows + 1, rows, viewPx, rowPx)
  }

  const moveTo = (at: number, extend: boolean): void => {
    const to = clampOffset(at, size)
    setAnchor(extend ? (anchor ?? cursor) : null)
    setCursor(to)
    setMessage('')
    reveal(to)
  }

  const [selFrom, selTo] = anchor === null ? [cursor, cursor] : [Math.min(anchor, cursor), Math.max(anchor, cursor)]
  const selected = anchor === null ? 0 : selTo - selFrom + 1

  /** The selection's bytes (or the cursor's), read through the cache where it has them, else from the bridge. */
  const copy = async (asText: boolean): Promise<void> => {
    const from = selFrom
    const length = Math.min(selTo - selFrom + 1, COPY_MAX)
    if (size === 0) return
    let bytes = cache.bytes(from, length)
    try {
      if (bytes.length < length) {
        const parts: Uint8Array[] = []
        for (let at = from; at < from + length; at += RANGE_MAX) {
          const r = await fetch(at, Math.min(RANGE_MAX, from + length - at))
          parts.push(r.bytes)
        }
        bytes = Uint8Array.from(parts.flatMap((p) => Array.from(p)))
      }
      await navigator.clipboard.writeText(asText ? charString(bytes) : hexString(bytes))
      const cut = selTo - selFrom + 1 > COPY_MAX ? ' (the first 1 MB)' : ''
      say(`Copied ${formatBytes(bytes.length)} B as ${asText ? 'characters' : 'hex'}${cut}`)
    } catch (err) {
      say(`Cannot copy: ${(err as Error).message}`)
    }
  }

  const say = (text: string): void => {
    setMessage(text)
    flash?.(text)
  }

  // Find (#165): forward from the byte after a selected match (else from the cursor), backward from before it; a
  // search that reaches the end wraps once. The match is selected, the cursor on its last byte. A search the bridge
  // stopped (10 s) leaves the cursor where it got to, so the next step goes on from there.
  const searching = useRef(0)
  const find = async ({ query, dir }: HexFindStep): Promise<void> => {
    if (!findBytes || size === 0) return
    const id = ++searching.current
    const back = dir < 0
    const from = back ? selFrom : anchor !== null ? selFrom + 1 : cursor
    const base = { patterns: query.patterns.map(toBase64), ignoreCase: query.ignoreCase, back }
    setMessage('Searching…')
    try {
      let r = await findBytes({ ...base, from })
      let wrapped = false
      if (r.offset === null && !r.stopped && id === searching.current) {
        r = await findBytes({ ...base, from: back ? r.size : 0 })
        wrapped = r.offset !== null
      }
      if (id !== searching.current) return
      if (r.offset === null) {
        if (!r.stopped) return say('Not found')
        const searched = formatBytes(Math.abs(r.reached - from))
        setAnchor(null)
        setCursor(clampOffset(r.reached, size))
        reveal(r.reached)
        return say(`Not found in the ${back ? 'last' : 'first'} ${searched} B searched (10 s); ${back ? 'Shift+' : ''}Enter searches on`)
      }
      const end = r.offset + query.patterns[r.index].length - 1
      setAnchor(r.offset)
      setCursor(end)
      reveal(r.offset)
      setMessage(`${wrapped ? (back ? 'Wrapped to the end · ' : 'Wrapped to the start · ') : ''}Found at ${hexOffset(r.offset, digits)}`)
    } catch (err) {
      if (id === searching.current) say(`Cannot search: ${(err as Error).message}`)
    }
  }
  // Only a step asked for while this view shows searches (not the last one, when another file or F5 remounts it);
  // the cursor it starts from is read then.
  const handled = useRef(findStep?.seq)
  useEffect(() => {
    if (!findStep || findStep.seq === handled.current) return
    handled.current = findStep.seq
    void find(findStep)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findStep])

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const move = KEY_MOVES[e.key]
    if (move && !e.altKey && !(e.ctrlKey && !move[1])) {
      e.preventDefault()
      e.stopPropagation()
      moveTo(moveCursor(cursor, (e.ctrlKey && move[1]) || move[0], viewRows, size), e.shiftKey)
      return
    }
    const k = e.key.toLowerCase()
    if (e.ctrlKey && !e.altKey && k === 'c') {
      e.preventDefault()
      e.stopPropagation()
      void copy(e.shiftKey)
    } else if (e.ctrlKey && !e.altKey && !e.shiftKey && k === 'g') {
      e.preventDefault()
      e.stopPropagation()
      setGoTo('')
    } else if (e.ctrlKey && !e.altKey && !e.shiftKey && k === 'a') {
      e.preventDefault()
      e.stopPropagation()
      if (size === 0) return
      setAnchor(0)
      setCursor(size - 1)
    } else if (e.key === 'Escape' && anchor !== null) {
      // The first Esc drops the selection, the next one goes to the viewer.
      e.preventDefault()
      e.stopPropagation()
      setAnchor(null)
    }
  }

  const clickAt = (e: React.MouseEvent): void => {
    const at = (e.target as HTMLElement).closest<HTMLElement>('[data-at]')?.dataset.at
    if (at === undefined) return
    moveTo(Number(at), e.shiftKey)
    box.current?.focus()
  }

  const lines: React.JSX.Element[] = []
  for (let r = first; r < first + shown; r++) {
    const start = r * ROW
    const hex: React.JSX.Element[] = []
    const chars: React.JSX.Element[] = []
    for (let i = 0; i < ROW; i++) {
      const at = start + i
      if (at >= size) break
      const b = cache.byte(at)
      const cls = at === cursor ? 'is-cursor' : selected && at >= selFrom && at <= selTo ? 'is-selected' : undefined
      hex.push(
        <span key={i} data-at={at} className={cls}>
          {b === undefined ? '··' : byteHex(b)}
        </span>,
      )
      chars.push(
        <span key={i} data-at={at} className={cls}>
          {b === undefined ? ' ' : byteChar(b)}
        </span>,
      )
      if (i === 7) hex.push(<span key="gap" className="hex-gap" />)
    }
    lines.push(
      <div key={r} className="hex-row">
        <span className="hex-offset">{hexOffset(start, digits)}</span>
        <span className="hex-bytes">{hex}</span>
        <span className="hex-chars">{chars}</span>
      </div>,
    )
  }

  const values = valuesAt(cache.bytes(cursor, 4))
  const error = cache.error(cursor)
  return (
    <div className="viewer-hex-wrap">
      <div
        ref={box}
        tabIndex={0}
        className="viewer-hex"
        style={{ '--hex-row': `${rowPx}px`, fontSize: `calc(0.8125rem * ${zoom})` } as React.CSSProperties}
        role="grid"
        aria-label="File bytes"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onKeyDown={onKeyDown}
        onMouseDown={clickAt}
      >
        <div className="hex-spacer" style={{ height: scrollHeight(rows, rowPx) }}>
          <div className="hex-lines" style={{ height: viewPx, transform: `translateY(${-shift}px)` }}>
            {size === 0 ? <div className="hex-row hex-empty">The file is empty.</div> : lines}
          </div>
        </div>
      </div>
      <div className="viewer-hex-status">
        {goTo !== null ? (
          <label className="hex-goto">
            Go to offset
            <input
              className="input"
              autoFocus
              spellCheck={false}
              value={goTo}
              placeholder="0x1F00, 7936, +100, 50%"
              onChange={(e) => setGoTo(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Enter') {
                  e.preventDefault()
                  const to = parseOffset(goTo, cursor, size)
                  if (to === null) return say(`Not an offset: ${goTo}`)
                  setGoTo(null)
                  moveTo(to, false)
                  box.current?.focus()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setGoTo(null)
                  box.current?.focus()
                }
              }}
              onBlur={() => setGoTo(null)}
            />
          </label>
        ) : (
          <span className="hex-pos">
            {hexOffset(cursor, digits)} ({cursor.toLocaleString()}){selected > 1 ? ` · ${formatBytes(selected)} B selected` : ''}
          </span>
        )}
        <span className="hex-values">
          {error
            ? `Cannot read here: ${error}`
            : message || values.map((v) => (v.value === null ? '' : `${v.label} ${v.value}`)).filter(Boolean).join('  ·  ')}
        </span>
      </div>
    </div>
  )
}

/** The bridge's readRange (through a viewer's request function) as the hex view's fetch. */
export function rangeFetch(read: (offset: number, length: number) => Promise<{ size: number; offset: number; data: string }>): FetchRange {
  return (offset, length) => read(offset, length).then((r) => ({ size: r.size, offset: r.offset, bytes: fromBase64(r.data) }))
}
