// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A panel's gallery view (#163): its entries as tiles. Everything else stays the panel's: the cursor and selection
// (store), keys, menus, rename in place, drag out and drops in, quick filter and search.
import { useLayoutEffect } from 'react'
import { store, type Panel, type Side } from './store'
import { UP } from './lib/entries'
import { getIcon, iconKey, useIconVersion } from './lib/icons'
import { ThumbLoader, useThumbVersion } from './lib/thumbs'
import { isVideo, laidOut, thumbFor, Tile, tileAt, tileTitle, useGrid, useWantThumbs } from './Gallery'
import { RenameInput } from './RenameInput'
import { useStore } from './useStore'

/** The panels' (and the gallery dialog's) thumbnails, from the active session's bridge. */
export const panelThumbs = new ThumbLoader((items, size) => window.pc.request('thumbs', { items, size }))

export function GalleryPanel({ side, p, dropRow }: { side: Side; p: Panel; dropRow: number | null }): React.JSX.Element {
  useIconVersion()
  useThumbVersion(panelThumbs)
  const g = useGrid(p.entries.length, p.thumbSize, p.cursor, (dir) => store.stepThumbSize(dir, side))
  // Cursor keys and pages move through the grid (store.moveTarget).
  useLayoutEffect(() => {
    store.gridCols[side] = g.cols
    store.pageSize[side] = g.pageRows
  }, [side, g.cols, g.pageRows])
  const bucket = useWantThumbs(panelThumbs, p.entries, p.path, p.provider, p.thumbSize, g, (i) => p.entries[i] === UP)
  const canDrag = p.provider === 'FileSystem'
  // Set-PcColor rules and Register-PcColor styles (lib/fileColors.ts); keysDef: a reload of keys.ps1 restyles.
  useStore((s) => s.keysDef)
  const styleCtx = { provider: p.provider, path: p.path, tags: p.tags }
  const tiles = laidOut(g).map((i) => {
    const e = p.entries[i]
    const up = e === UP
    const req = up ? null : iconKey(e, p.path, p.provider)
    const { x, y } = tileAt(g, i)
    const dirSize = e.d ? (p.dirSizes.get(e.n) ?? (e.s >= 0 ? e.s : undefined)) : undefined
    return (
      <Tile
        key={e.n}
        index={i}
        name={e.n}
        thumb={up ? '' : thumbFor(panelThumbs, e, p.path, p.provider, bucket)}
        icon={up ? 'up' : req ? getIcon(req) : undefined}
        video={!e.d && isVideo(e.n)}
        dir={e.d}
        hidden={e.a.includes('h') || e.a.includes('s')}
        fileStyle={up ? undefined : store.fileStyler.styleOf(e, styleCtx)}
        x={x}
        y={y}
        w={g.tileW}
        h={g.tileH}
        size={p.thumbSize}
        title={tileTitle(e, dirSize)}
        isCursor={i === p.cursor}
        isSelected={p.selected.has(e.n)}
        isDropTarget={dropRow === i}
        draggable={canDrag && !up}
        rename={p.renaming && i === p.cursor ? <RenameInput name={e.n} /> : undefined}
        onDragStart={(ev) => {
          ev.preventDefault()
          store.startDrag(side, i)
        }}
        onMouseDown={(ev) => {
          ev.stopPropagation()
          if (ev.button === 0) store.clickRow(side, i, ev.ctrlKey, ev.shiftKey)
        }}
        onDoubleClick={() => store.dispatch('open')}
        onContextMenu={(ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          if (ev.shiftKey) void store.openShellMenu(side, i, ev.clientX, ev.clientY, true)
          else void store.openContextMenu(side, i, ev.clientX, ev.clientY)
        }}
      />
    )
  })
  return (
    <div ref={g.ref} className="panel-list panel-gallery" onScroll={g.onScroll}>
      <div style={{ height: g.height, position: 'relative' }}>{tiles}</div>
    </div>
  )
}
