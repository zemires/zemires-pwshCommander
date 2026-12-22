// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The gallery's grid (#163): tiles with a thumbnail and the name on one line, virtualized by rows. Used by the panels'
// gallery view (GalleryPanel.tsx) and the folder viewer (GalleryViewer.tsx). Imports no store, so the viewer window
// can use it.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FileStyle } from '@shared/protocol'
import { exactSize, formatSize, formatTime } from './lib/entries'
import { fileStyleProps } from './lib/decorations'
import { isVideo, thumbBucket, thumbKey, thumbRequest, type ThumbItem, type ThumbLoader } from './lib/thumbs'

/** Space around a thumbnail in its tile, and the name line under it (px). */
const PAD = 6
const NAME_H = 20
/** Rows laid out above and below the visible ones. */
const OVERSCAN_ROWS = 1

export interface GridLayout {
  ref: React.RefObject<HTMLDivElement | null>
  onScroll: (ev: React.UIEvent<HTMLDivElement>) => void
  cols: number
  /** Rows that fit in the view (PgUp/PgDn). */
  pageRows: number
  tileW: number
  tileH: number
  /** The items laid out now: [first, last). */
  first: number
  last: number
  height: number
}

/**
 * A virtualized grid of `count` tiles of a thumbnail `size`: as many columns as fit (the tiles share the width), the
 * cursor's row kept in view. `zoom` gets Ctrl+wheel (1 larger, -1 smaller).
 */
export function useGrid(count: number, size: number, cursor: number, zoom?: (dir: 1 | -1) => void): GridLayout {
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 400, h: 300 })
  const [scrollTop, setScrollTop] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // React's wheel listeners are passive: Ctrl+wheel must not zoom the page, so this one is not.
  const zoomRef = useRef(zoom)
  useEffect(() => {
    zoomRef.current = zoom
  })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (ev: WheelEvent): void => {
      if (!ev.ctrlKey || !zoomRef.current) return
      ev.preventDefault()
      if (ev.deltaY !== 0) zoomRef.current(ev.deltaY < 0 ? 1 : -1)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])
  const cols = Math.max(1, Math.floor(box.w / (size + 2 * PAD)))
  const tileW = Math.floor(box.w / cols)
  const tileH = size + 2 * PAD + NAME_H
  const rows = Math.ceil(count / cols)
  const pageRows = Math.max(1, Math.floor(box.h / tileH))
  // Keep the cursor's row in view.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || count === 0) return
    const top = Math.floor(cursor / cols) * tileH
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + tileH > el.scrollTop + el.clientHeight) el.scrollTop = top + tileH - el.clientHeight
  }, [cursor, cols, tileH, count])
  const firstRow = Math.max(0, Math.floor(scrollTop / tileH) - OVERSCAN_ROWS)
  const lastRow = Math.min(rows, Math.ceil((scrollTop + box.h) / tileH) + OVERSCAN_ROWS)
  return {
    ref,
    onScroll: (ev) => setScrollTop(ev.currentTarget.scrollTop),
    cols,
    pageRows,
    tileW,
    tileH,
    first: firstRow * cols,
    last: Math.min(count, lastRow * cols),
    height: rows * tileH,
  }
}

/**
 * Asks the loader for the thumbnails of the tiles laid out, then those of the next screen, at the bucket for size;
 * `skip` leaves items out (".."). Runs after each render, so scrolling replaces what was waiting.
 */
export function useWantThumbs(
  loader: ThumbLoader,
  items: readonly ThumbItem[],
  dir: string,
  provider: string,
  size: number,
  g: GridLayout,
  skip?: (i: number) => boolean,
): number {
  const bucket = thumbBucket(size, window.devicePixelRatio)
  const ahead = Math.min(items.length, g.last + g.pageRows * g.cols)
  useEffect(() => {
    const wanted = []
    for (let i = g.first; i < ahead; i++) {
      if (skip?.(i)) continue
      const e = items[i]
      const req = thumbRequest(e, dir, provider)
      wanted.push({ key: thumbKey(req, e, bucket), req })
    }
    loader.want(wanted, bucket)
  })
  return bucket
}

/** The tile's URL for item e (undefined while it is being made, '' when there is none). */
export function thumbFor(loader: ThumbLoader, e: ThumbItem, dir: string, provider: string, bucket: number): string | undefined {
  return loader.get(thumbKey(thumbRequest(e, dir, provider), e, bucket))
}

/** A tile's hover text: the full name and the details the list's columns show. */
export function tileTitle(e: ThumbItem, dirSize?: number | null): string {
  if (e.n === '..') return 'Parent folder'
  const lines = [e.n]
  if (e.d) lines.push(dirSize != null && dirSize >= 0 ? `Folder · ${formatSize(dirSize)} (${exactSize(dirSize)})` : 'Folder')
  else if (e.s >= 0) lines.push(`${formatSize(e.s)} (${exactSize(e.s)})`)
  if (e.m > 0) lines.push(formatTime(e.m))
  return lines.join('\n')
}

export interface TileProps {
  index: number
  name: string
  /** The thumbnail (pcmedia: URL); '' none; undefined while it is made. */
  thumb: string | undefined
  /** The small shell icon shown until (or instead of) a thumbnail; 'up' for "..". */
  icon?: string
  video: boolean
  dir: boolean
  hidden?: boolean
  x: number
  y: number
  w: number
  h: number
  size: number
  title: string
  isCursor: boolean
  isSelected?: boolean
  isDropTarget?: boolean
  draggable?: boolean
  /** The inline rename box, in place of the name. */
  rename?: React.ReactNode
  /** A colour rule's style for the name (Register-PcColor). */
  fileStyle?: FileStyle
  onMouseDown?: (ev: React.MouseEvent) => void
  onDoubleClick?: () => void
  onContextMenu?: (ev: React.MouseEvent) => void
  onDragStart?: (ev: React.DragEvent) => void
}

export const Tile = memo(function Tile(p: TileProps) {
  // A thumbnail that fails to load shows the icon instead.
  const [broken, setBroken] = useState<string | null>(null)
  const thumb = p.thumb && p.thumb !== broken ? p.thumb : ''
  const fs = fileStyleProps(p.fileStyle)
  const cls =
    'tile' +
    (p.dir ? ' is-dir' : '') +
    (p.hidden ? ' is-hidden' : '') +
    (p.isCursor ? ' is-cursor' : '') +
    (p.isSelected ? ' is-selected' : '') +
    (p.isDropTarget ? ' is-drop-target' : '')
  return (
    <div
      className={cls}
      data-index={p.index}
      title={p.rename ? undefined : p.title}
      style={{ transform: `translate(${p.x}px, ${p.y}px)`, width: p.w, height: p.h }}
      draggable={p.draggable && !p.rename}
      onDragStart={p.onDragStart}
      onMouseDown={p.onMouseDown}
      onDoubleClick={p.onDoubleClick}
      onContextMenu={p.onContextMenu}
    >
      <div className="tile-thumb" style={{ height: p.size }}>
        {thumb ? (
          <img src={thumb} alt="" draggable={false} decoding="async" onError={() => setBroken(p.thumb ?? null)} />
        ) : p.icon === 'up' ? (
          <svg className="tile-up" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3 3.5 7.5h3V13h3V7.5h3z" fill="currentColor" />
          </svg>
        ) : p.icon ? (
          <img className="tile-icon" src={p.icon} alt="" draggable={false} />
        ) : (
          <span className={`tile-wait${p.thumb === undefined ? ' is-loading' : ''}`} />
        )}
        {p.video && thumb && (
          <svg className="tile-play" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="11" />
            <path d="M10 8v8l6-4z" />
          </svg>
        )}
      </div>
      <div className={`tile-name ${fs.className}`} style={fs.style as React.CSSProperties | undefined}>
        {p.rename ?? p.name}
      </div>
    </div>
  )
})

/** The indexes of the tiles laid out now. */
export function laidOut(g: GridLayout): number[] {
  return Array.from({ length: Math.max(0, g.last - g.first) }, (_, k) => g.first + k)
}

/** Where tile i sits in a grid. */
export function tileAt(g: GridLayout, i: number): { x: number; y: number } {
  return { x: (i % g.cols) * g.tileW, y: Math.floor(i / g.cols) * g.tileH }
}

export { isVideo }
