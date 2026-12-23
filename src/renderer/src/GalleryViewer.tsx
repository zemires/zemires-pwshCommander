// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// F3 / Alt+F3 on a folder (#163): its files as thumbnails, in the viewer dialog (Dialogs.tsx) or a window of its own
// (ViewerWindow.tsx). It is for looking: no file operations, no subfolders. Enter opens a file in the F3 viewer,
// whose Esc comes back here; PgUp/PgDn there step through the gallery. Imports no store.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { GalleryContent } from '@shared/ipc'
import { viewerMedia } from '@shared/media'
import { loadViewer, type ViewerRequest } from '@shared/viewer'
import type { ViewerDialog } from './store/types'
import { Viewer } from './Viewer'
import type { OpenDoc } from './DocView'
import { isVideo, laidOut, thumbFor, Tile, tileAt, tileTitle, useGrid, useWantThumbs } from './Gallery'
import { moveTarget, clampCursor, type CursorMove } from './lib/cursor'
import { joinPath } from './lib/entries'
import { clampThumb, stepThumb, useThumbVersion, type ThumbLoader } from './lib/thumbs'
import { THUMB_MAX, THUMB_MIN } from '@shared/ipc'

const KEY_MOVES: Record<string, CursorMove> = {
  ArrowUp: 'cursorUp',
  ArrowDown: 'cursorDown',
  ArrowLeft: 'cursorLeft',
  ArrowRight: 'cursorRight',
  PageUp: 'pageUp',
  PageDown: 'pageDown',
  Home: 'home',
  End: 'end',
}

export function GalleryViewer({
  gallery,
  content,
  loader,
  request,
  close,
  detach,
  openDoc,
}: {
  gallery: GalleryContent
  /** The folder is in a content store (Az:…): its media are downloaded by the bridge to be viewed. */
  content?: boolean
  loader: ThumbLoader
  /** The bridge's read and media ops, for viewing a file. */
  request: ViewerRequest
  close: () => void
  /** Into a window of its own (Alt+F3), at the current size; none in such a window. */
  detach?: (size: number) => void
  /** Opens the Markdown file a viewed document links to. */
  openDoc?: OpenDoc
}): React.JSX.Element {
  useThumbVersion(loader)
  const [size, setSize] = useState(() => clampThumb(gallery.size))
  const [filter, setFilter] = useState('')
  const [cursor, setCursor] = useState(0)
  const [open, setOpen] = useState<{ index: number; d: ViewerDialog } | null>(null)
  const items = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return f ? gallery.items.filter((e) => e.n.toLowerCase().includes(f)) : gallery.items
  }, [gallery.items, filter])
  const at = clampCursor(cursor, items.length)
  const g = useGrid(items.length, size, at, (dir) => setSize((s) => stepThumb(s, dir)))
  const bucket = useWantThumbs(loader, items, gallery.path, gallery.provider, size, g)
  const box = useRef<HTMLDivElement>(null)
  const filterBox = useRef<HTMLInputElement>(null)
  const viewToken = useRef(0)
  // Back from a file (or at first): the grid takes the keys.
  useEffect(() => {
    if (!open) box.current?.focus()
  }, [open])

  /** Views item i of the shown items in the F3 viewer, read through `request`. */
  const openAt = (i: number): void => {
    const e = items[i]
    if (!e) return
    const path = joinPath(gallery.path, e.n)
    const kind = viewerMedia(path, gallery.provider, content)?.type.kind
    const token = ++viewToken.current
    setCursor(i)
    setOpen({
      index: i,
      d: { kind: 'viewer', title: path, head: null, error: null, provider: gallery.provider, content, ...(kind ? { media: { kind, url: null, size: e.s } } : {}) },
    })
    loadViewer(request, path, gallery.provider, e.s, content).then(
      ({ head, media }) => token === viewToken.current && setOpen((o) => o && { ...o, d: { ...o.d, head, error: null, ...(media ? { media } : {}) } }),
      (err: Error) => token === viewToken.current && setOpen((o) => o && { ...o, d: { ...o.d, error: err.message } }),
    )
  }

  // The grid stays mounted (hidden) while a file is viewed, so it keeps its layout and scroll position.
  const viewer = open && (
    <Viewer
      d={open.d}
      close={() => {
        viewToken.current++
        setOpen(null)
      }}
      step={(delta) => {
        const i = open.index + delta
        if (i >= 0 && i < items.length) openAt(i)
      }}
      reload={() => openAt(open.index)}
      request={request}
      openDoc={openDoc}
    />
  )

  const onKeyDown = (ev: React.KeyboardEvent): void => {
    const move = KEY_MOVES[ev.key]
    let handled = true
    if (move && !ev.altKey && !ev.ctrlKey) setCursor(clampCursor(moveTarget(move, at, items.length, g.pageRows, g.cols), items.length))
    else if (ev.key === 'Enter') openAt(at)
    else if (ev.key === 'F3' && ev.altKey) detach?.(size)
    else if (ev.key === 'Escape' || ev.key === 'F3' || ev.key === 'q') close()
    else if ((ev.ctrlKey && ev.key.toLowerCase() === 'f') || ev.key === '/' || ev.key === 'F7') {
      filterBox.current?.focus()
      filterBox.current?.select()
    } else if (ev.key === '+' || (ev.ctrlKey && ev.code === 'NumpadAdd')) setSize((s) => stepThumb(s, 1))
    else if (ev.key === '-' || (ev.ctrlKey && ev.code === 'NumpadSubtract')) setSize((s) => stepThumb(s, -1))
    else handled = false
    if (handled) {
      ev.preventDefault()
      ev.stopPropagation()
    }
  }

  const tiles = laidOut(g).map((i) => {
    const e = items[i]
    const { x, y } = tileAt(g, i)
    return (
      <Tile
        key={e.n}
        index={i}
        name={e.n}
        thumb={thumbFor(loader, e, gallery.path, gallery.provider, bucket)}
        video={isVideo(e.n)}
        dir={false}
        x={x}
        y={y}
        w={g.tileW}
        h={g.tileH}
        size={size}
        title={tileTitle(e)}
        isCursor={i === at}
        onMouseDown={(ev) => {
          if (ev.button === 0) setCursor(i)
        }}
        onDoubleClick={() => openAt(i)}
      />
    )
  })
  const shown = filter ? `${items.length} of ${gallery.items.length} files` : `${items.length} files`
  return (
    <>
    {viewer}
    <div className="viewer gallery-viewer" style={open ? { display: 'none' } : undefined} onKeyDown={onKeyDown}>
      <div className="viewer-bar">
        <p className="viewer-meta">{shown} · Enter: view · +/− or Ctrl+wheel: size · Esc to close</p>
        <input
          type="range"
          className="gallery-size"
          min={THUMB_MIN}
          max={THUMB_MAX}
          step={8}
          value={size}
          aria-label="Thumbnail size"
          title={`Thumbnail size: ${size} px`}
          onChange={(ev) => setSize(clampThumb(Number(ev.target.value)))}
          onKeyDown={(ev) => ev.stopPropagation()}
        />
        <div className="viewer-find" role="search">
          <input
            ref={filterBox}
            className="input"
            type="search"
            placeholder="Filter names (Ctrl+F)"
            aria-label="Filter names"
            spellCheck={false}
            value={filter}
            onChange={(ev) => {
              setFilter(ev.target.value)
              setCursor(0)
            }}
            onKeyDown={(ev) => {
              if (ev.key === 'Escape' && filter) {
                ev.preventDefault()
                setFilter('')
                box.current?.focus()
              } else if (ev.key === 'Enter' || ev.key === 'ArrowDown') {
                ev.preventDefault()
                box.current?.focus()
              } else if (ev.key === 'Escape') return
              ev.stopPropagation()
            }}
          />
        </div>
        {detach && (
          <button type="button" className="viewer-find-btn viewer-detach" title="Open in its own window (Alt+F3)" aria-label="Open in its own window" onClick={() => detach(size)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
            </svg>
          </button>
        )}
      </div>
      <div ref={box} tabIndex={0} className="gallery-box">
        <div ref={g.ref} className="gallery-grid" onScroll={g.onScroll}>
          <div style={{ height: g.height, position: 'relative' }}>{tiles}</div>
        </div>
        {items.length === 0 && <p className="dialog-message">No file names match.</p>}
      </div>
    </div>
    </>
  )
}
