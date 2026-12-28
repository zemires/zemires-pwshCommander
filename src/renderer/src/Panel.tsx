// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { THUMB_MAX, THUMB_MIN } from '@shared/ipc'
import type { Entry, FileStyle, FormatColumn, PluginColumn } from '@shared/protocol'
import { store, type Side } from './store'
import { useStore } from './useStore'
import {
  UP,
  dateWidth,
  exactSize,
  formatNameColumn,
  formatSize,
  formatTime,
  quickPattern,
  emptyColumns,
  splitExt,
  titleIfCut,
  type QuickMode,
  type SortKey,
} from './lib/entries'
import { getIcon, iconKey, useIconVersion } from './lib/icons'
import { COLUMN_LABELS, columnTexts, layoutKey, panelColumns, withoutColumns, type PanelColumn } from './lib/columns'
import { columnRoom, columnTracks, draggedWidth, formatColumns, listMetrics, narrowColumns, usageColumns, widthInChars } from './lib/layout'
import { textWidth } from './lib/textWidth'
import { barShare, cellTitle, largest, percentText, progressText, usageCell } from './lib/usage'
import { spaceLevel, spaceText, spaceTitle, usedShare } from './lib/diskSpace'
import { countText, panelCounts, sizeText, statusTitle } from './lib/panelStatus'
import { fileStyleProps } from './lib/decorations'
import { SgrText } from './SgrText'
import { altSearchChar, keyHints } from './lib/keys'
import { GalleryPanel } from './GalleryPanel'
import { RenameInput } from './RenameInput'
import type { PanelView } from './store/types'

const OVERSCAN = 6

/** No plugin columns (one array, so memoized rows do not re-render). */
const NO_COLUMNS: PluginColumn[] = []

/** How far a pressed header moves before it is dragged: less is a click (sort). */
const DRAG_START = 4

export function Panel({ side }: { side: Side }): React.JSX.Element {
  const p = useStore((s) => s[side])
  const showHidden = useStore((s) => s.showHidden)
  const active = useStore((s) => s.active === side)
  const focused = useStore((s) => s.active === side && s.focus === 'panel' && s.dialog === null)
  const fontSize = useStore((s) => s.config.listFontSize)
  const showIcons = useStore((s) => s.config.showIcons)
  useIconVersion()
  // The PowerShell format view, when this folder has one (not inside archives).
  const fmt = p.view === 'format' && p.format && p.format.columns.length > 0 ? p.format : null
  // Plugin columns (Register-PcColumn) show in the normal view only.
  const extra = fmt ? NO_COLUMNS : p.columns
  useStore((s) => s.dateFormat)
  // Colour rules (Set-PcColor) come with the key mappings: a reload of keys.ps1 restyles the rows.
  useStore((s) => s.keysDef)
  const styleCtx = { provider: p.provider, path: p.path, tags: p.tags }
  const list = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(400)
  // The list's width: plugin columns give way to the name in a narrow panel (listMetrics).
  const [width, setWidth] = useState(0)
  // Built-in columns nothing in this folder fills (outside the file system): left out, so the rest get the room.
  const empty = useMemo(() => (fmt ? '' : emptyColumns(p.raw, p.provider)), [fmt, p.raw, p.provider])
  // The user's layout of this provider's columns (config.columns), and without those that would push the names out of
  // a narrow panel. The rows are memoized on this list: it changes only when the columns do.
  const layout = useStore((s) => s.config.columns[layoutKey(p)])
  const allCols = useMemo(() => panelColumns(layout, extra, empty), [layout, extra, empty])
  const narrow = narrowColumns(allCols, fontSize, showIcons, dateWidth(), width)
  const cols = useMemo(() => withoutColumns(allCols, narrow), [allCols, narrow])
  // A header being dragged to another place: its column, and where the marker is in the header row (null: no move).
  const [colDrag, setColDrag] = useState<{ id: string; mark: number | null } | null>(null)
  const metrics = listMetrics(fontSize, showIcons)
  const ROW = metrics.row
  const nameCol = fmt ? formatNameColumn(fmt.columns, p.entries) : -1
  // Drag and drop: rows drag out of file-system panels; files drop on a folder row (dropRow) or the panel
  // (dropRow -1). null = no drag over this panel. The drag itself comes from the app's drop target
  // (store/drops.ts), which finds the panel and row under the pointer (data-side, the row's data-index).
  const hover = useStore((s) => s.dropHover)
  const dropRow = hover?.target === 'panel' && hover.side === side ? hover.row : null
  // Shift held while dragging over the panel, or a source that allows nothing but a move: the drop moves.
  const dropMove = hover?.target === 'panel' && hover.side === side && hover.move
  const canDrag = p.provider === 'FileSystem'
  const gallery = p.view === 'gallery'
  // Disk usage (#33): sizes on disk with bars, relative to the largest item; percentages of the shown folder.
  const usage = p.view === 'usage' ? p.usage : null
  const level = usage?.level && usage.level.path === p.path ? usage.level : null
  const usageMax = usage ? largest(p.entries, level) : 0
  const usageTotal = level?.node.size ?? 0

  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setHeight(el.clientHeight)
      setWidth(el.clientWidth)
      store.pageSize[side] = Math.max(1, Math.floor(el.clientHeight / ROW) - 1)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [side, ROW, gallery])

  // Keep the cursor row in view.
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const top = p.cursor * ROW
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + ROW > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW - el.clientHeight
  }, [p.cursor, p.entries, ROW, gallery])

  const first = gallery ? 0 : Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN)
  const last = gallery ? 0 : Math.min(p.entries.length, Math.ceil((scrollTop + height) / ROW) + OVERSCAN)
  const rows: React.JSX.Element[] = []
  for (let i = first; i < last; i++) {
    const e = p.entries[i]
    let icon: string | null = null
    if (showIcons) {
      if (e === UP) icon = 'up'
      else {
        const req = iconKey(e, p.path, p.provider)
        icon = req ? (getIcon(req) ?? '') : ''
      }
    }
    rows.push(
      <Row
        key={e.n}
        side={side}
        index={i}
        entry={e}
        icon={icon}
        top={i * ROW}
        isCursor={i === p.cursor}
        isSelected={p.selected.has(e.n)}
        dirSize={e.d ? folderSize(e, p.dirSizes) : undefined}
        renaming={p.renaming && i === p.cursor}
        format={fmt?.columns}
        nameCol={nameCol}
        draggable={canDrag && e !== UP}
        isDropTarget={dropRow === i}
        columns={cols}
        usage={usage ? usageRow(e, level, usageMax, usageTotal) : undefined}
        fileStyle={e === UP ? undefined : store.fileStyler.styleOf(e, styleCtx)}
      />,
    )
  }

  // Status line: what the panel shows (with a quick filter, what it lets through) and the selection.
  const counts = panelCounts(
    (p.filter ? p.entries : p.raw).filter((e) => e !== UP),
    p.selected,
    p.dirSizes,
    showHidden,
  )
  const selection = counts.selFiles + counts.selDirs > 0

  // Click: sort by the column (ascending); click the sorted column again to reverse it. Folders stay on top.
  const col = (k: SortKey, label: string): React.JSX.Element => {
    const on = p.sort.key === k
    return (
      <button
        key={k}
        type="button"
        tabIndex={-1}
        className={`panel-col c-${k}${on ? ' is-sorted' : ''}`}
        aria-sort={on ? (p.sort.desc ? 'descending' : 'ascending') : 'none'}
        title={on ? `Sorted by ${label.toLowerCase()}, ${p.sort.desc ? 'descending' : 'ascending'}: click to reverse` : `Sort by ${label.toLowerCase()}`}
        onMouseDown={(ev) => ev.preventDefault()}
        onClick={() => store.sortBy(k, side)}
      >
        <span className="panel-col-label">{label}</span>
        {on && (
          <svg className="panel-col-arrow" viewBox="0 0 10 10" aria-hidden="true">
            <path d={p.sort.desc ? 'M2 3.5 5 6.5 8 3.5' : 'M2 6.5 5 3.5 8 6.5'} />
          </svg>
        )}
      </button>
    )
  }

  /**
   * Drags a column's left edge, the one that faces Name: Name takes up the slack, so the right one stays put. Only
   * the panel's --cols changes meanwhile (no render per move); the width is saved on release. Not a click on the
   * panel or the header: the keyboard stays where it is, and nothing is sorted.
   */
  const startResize = (ev: React.MouseEvent<HTMLElement>, id: string): void => {
    ev.preventDefault()
    ev.stopPropagation()
    const cell = ev.currentTarget.parentElement
    const section = ev.currentTarget.closest<HTMLElement>('.panel')
    if (ev.button !== 0 || !cell || !section) return
    const startX = ev.clientX
    const start = cell.getBoundingClientRect().width
    const room = Math.max(start, columnRoom(cols, id, fontSize, showIcons, dateWidth(), width))
    // None until the mouse moves: a press alone (a double click has two) changes nothing.
    let chars: number | undefined
    const move = (e: MouseEvent): void => {
      if (chars === undefined && e.clientX === startX) return
      const w = draggedWidth(cols, id, Math.max(0, Math.min(room, start + startX - e.clientX)), fontSize, showIcons, dateWidth(), width)
      chars = w
      const dragged = cols.map((c) => (c.id === id ? { ...c, width: w } : c))
      section.style.setProperty('--cols', columnTracks(dragged, fontSize, showIcons, dateWidth(), width || undefined))
    }
    const up = (e: MouseEvent): void => {
      move(e)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      if (chars !== undefined) store.setColumnWidths(side, [[id, chars]])
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  /**
   * Makes columns as wide as their widest text or header, as far as the names leave room; plugin columns and Ext
   * without that limit, as they give way to the names when drawn.
   */
  const fitColumns = (which: readonly PanelColumn[]): void => {
    const header = list.current?.closest('.panel')?.querySelector('.panel-cols')
    const row = list.current?.querySelector('.row:not(.is-selected)') ?? list.current
    if (!header || !row) return
    const style = getComputedStyle(row)
    const fits = which.flatMap((c) => {
      const cell = header.querySelector(`[data-col="${CSS.escape(c.id)}"]`)
      const label = cell?.querySelector('.panel-col-label')
      if (!cell || !label) return []
      // A sorted column's header has the arrow too (9px and its gap); room for it, so sorting later does not cut the name.
      const head = label.scrollWidth + (cell.querySelector('button') ? 12 : 0)
      const texts = columnTexts(c, p.entries, (e) => folderSize(e, p.dirSizes))
      return [{ c, now: cell.getBoundingClientRect().width, want: Math.max(head, textWidth(texts, style, c.id !== 'ext')) + 2 }]
    })
    // Those that get narrower first: they make room for the others.
    fits.sort((a, b) => a.want - a.now - (b.want - b.now))
    let fitted = cols
    const widths = fits.map(({ c, now, want }) => {
      const givesWay = c.def !== undefined || c.id === 'ext'
      const room = givesWay ? want : Math.max(now, columnRoom(fitted, c.id, fontSize, showIcons, dateWidth(), width))
      const w = widthInChars(want, fontSize, room)
      fitted = fitted.map((x) => (x.id === c.id ? { ...x, width: w } : x))
      return [c.id, w] as const
    })
    if (widths.length > 0) store.setColumnWidths(side, widths)
  }

  // For the header menu and the fitColumns action, with what the panel shows now.
  useEffect(() => {
    store.columnFitter[side] = fmt || usage || gallery ? null : () => fitColumns(cols)
  })

  /**
   * Drags a header to another place among those after Name; a marker shows where. Less than DRAG_START px is a click
   * (sort), and Esc cancels (store.cancelDrag).
   */
  const startMove = (ev: React.MouseEvent<HTMLElement>, id: string): void => {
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
          setColDrag(null)
        }
      }
      const cells = [...header.querySelectorAll<HTMLElement>('[data-col]')].map((el) => ({ id: el.dataset.col ?? '', r: el.getBoundingClientRect() }))
      // It goes before the first column whose middle is right of the pointer.
      const next = cells.findIndex(({ r }) => e.clientX < r.left + r.width / 2)
      const at = next < 0 ? cells.length : next
      const from = cells.findIndex((c) => c.id === id)
      const stays = at === from || at === from + 1
      after = stays ? undefined : at === 0 ? 'name' : cells[at - 1].id
      // In the middle of the gap between two columns (8px).
      const x = at === cells.length ? cells[at - 1].r.right + 4 : cells[at].r.left - 4
      const mark = stays ? null : Math.round(x - header.getBoundingClientRect().left)
      setColDrag((d) => (d?.id === id && d.mark === mark ? d : { id, mark }))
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
      setColDrag(null)
      if (after !== undefined) store.moveColumn(side, id, after)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const hints = keyHints(store.keymap)
  const driveKey = hints.get(side === 'left' ? 'drivesLeft' : 'drivesRight')
  const historyTitle = [
    `Folder history${hints.get('folderHistory') ? ` (${hints.get('folderHistory')})` : ''}`,
    hints.get('back') && `Back: ${hints.get('back')}`,
    hints.get('forward') && `Forward: ${hints.get('forward')}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const withKey = (title: string, action: string): string => (hints.get(action) ? `${title} (${hints.get(action)})` : title)
  const formatTitle =
    p.view === 'format'
      ? fmt
        ? `PowerShell format view${fmt.view ? ` "${fmt.view}"` : ''} of ${fmt.type}`
        : p.format?.error
          ? `PowerShell format view failed: ${p.format.error}`
          : 'PowerShell format view (not available here)'
      : withKey('PowerShell format view (Get-FormatData of the items’ type)', 'formatView')
  const views: { view: PanelView; label: string; title: string; icon: React.JSX.Element }[] = [
    {
      view: 'normal',
      label: 'List view',
      title: withKey('List: name, extension, size, date', 'normalView'),
      icon: <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />,
    },
    {
      view: 'format',
      label: 'PowerShell format view',
      title: formatTitle,
      icon: (
        <>
          <rect x="2" y="3" width="12" height="10" rx="1.5" />
          <path d="M2 6.5h12M6.5 6.5V13" />
        </>
      ),
    },
    {
      view: 'gallery',
      label: 'Gallery view',
      title: withKey('Gallery: thumbnails (Ctrl+wheel: size)', 'galleryView'),
      icon: (
        <>
          <rect x="2" y="2.5" width="5" height="5" rx="1" />
          <rect x="9" y="2.5" width="5" height="5" rx="1" />
          <rect x="2" y="9" width="5" height="5" rx="1" />
          <rect x="9" y="9" width="5" height="5" rx="1" />
        </>
      ),
    },
    {
      view: 'usage',
      label: 'Disk usage view',
      title: withKey('Disk usage: folder sizes on disk, largest first (Esc stops counting, Ctrl+R counts again)', 'usageView'),
      icon: <path d="M2.5 4h11M2.5 8h7M2.5 12h4" strokeWidth="2" />,
    },
  ]
  const usageCol = (k: 'name' | 'size', label: string, cls: string): React.JSX.Element => {
    const on = usage?.sort.key === k
    return (
      <button
        type="button"
        tabIndex={-1}
        className={`panel-col ${cls}${on ? ' is-sorted' : ''}`}
        aria-sort={on ? (usage?.sort.desc ? 'descending' : 'ascending') : 'none'}
        title={`Sort by ${label.toLowerCase()}`}
        onMouseDown={(ev) => ev.preventDefault()}
        onClick={() => store.usageSortBy(k, side)}
      >
        <span className="panel-col-label">{label}</span>
        {on && (
          <svg className="panel-col-arrow" viewBox="0 0 10 10" aria-hidden="true">
            <path d={usage?.sort.desc ? 'M2 3.5 5 6.5 8 3.5' : 'M2 6.5 5 3.5 8 6.5'} />
          </svg>
        )}
      </button>
    )
  }
  const counting = !!usage && (!usage.ev || (!usage.ev.done && !usage.ev.stopped))

  return (
    <section
      className={`panel${active ? ' is-active' : ''}${focused ? ' is-focused' : ''}${dropRow === -1 ? ' is-drop-target' : ''}`}
      data-side={side}
      style={
        usage
          ? ({ '--cols': usageColumns(fontSize, showIcons ? metrics.icon : null) } as React.CSSProperties)
          : fmt
          ? ({ '--cols': formatColumns(fmt.columns, fontSize, showIcons ? metrics.icon : null) } as React.CSSProperties)
          : ({ '--cols': columnTracks(cols, fontSize, showIcons, dateWidth(), width || undefined) } as React.CSSProperties)
      }
      onMouseDown={() => store.activate(side)}
      onContextMenu={(ev) => ev.preventDefault()}
    >
      <header
        className="panel-path"
        title={p.path ? `${p.path}\nDouble click to copy the path, right click for its menu` : undefined}
        onDoubleClick={(ev) => {
          // The header's buttons (drive, history, view…) keep their own clicks.
          if ((ev.target as Element).closest('button')) return
          store.copyPanelPath(side)
        }}
        onContextMenu={(ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          if ((ev.target as Element).closest('button, input')) return
          // Shift: the Windows menu with its extended verbs, as on a row.
          if (ev.shiftKey) void store.openFolderMenu(side, ev.clientX, ev.clientY, true)
          else store.openPathMenu(side, ev.clientX, ev.clientY)
        }}
      >
        <button
          type="button"
          tabIndex={-1}
          className="panel-tool panel-drive"
          aria-label="Choose drive"
          title={`Choose drive or provider${driveKey ? ` (${driveKey})` : ''}`}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => {
            store.activate(side)
            store.drives(side)
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2" y="5" width="12" height="6" rx="1.5" />
            <path d="M4.5 8h4" />
            <circle cx="11.5" cy="8" r="0.6" />
          </svg>
        </button>
        <span className="panel-provider">{p.provider === 'FileSystem' ? '' : p.provider}</span>
        {/* rtl puts the ellipsis on the left (the end of a long path stays visible); the bdi keeps the
            path itself left-to-right, or trailing punctuation moves ("C:\" would show as "\:C"). */}
        <span className="panel-path-text">
          <bdi dir="ltr">{p.path || '…'}</bdi>
        </span>
        {p.filter && !p.quick && (
          <span className="panel-filter" title="Quick filter (Ctrl+S to edit, Esc to clear)">
            {p.filter}
          </span>
        )}
        {p.loading && <span className="panel-loading" aria-label="loading" />}
        {p.space && (
          <span className={`panel-space is-${spaceLevel(p.space)}`} title={spaceTitle(p.space)}>
            <span className="panel-space-text">{spaceText(p.space)}</span>
            <span className="panel-space-bar" aria-hidden="true">
              <span style={{ width: `${usedShare(p.space) * 100}%` }} />
            </span>
          </span>
        )}
        <div className="panel-tools">
          <button
            type="button"
            tabIndex={-1}
            className="panel-tool"
            aria-label="Folder history"
            title={historyTitle}
            disabled={p.history.paths.length === 0}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => {
              store.activate(side)
              store.historyMenu(side)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.8 8a5.2 5.2 0 1 0 1.5-3.7" />
              <path d="M2.5 2.5v2.5H5" />
              <path d="M8 5v3.2l2.2 1.4" />
            </svg>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="panel-tool"
            aria-label="Refresh"
            title="Refresh"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => {
              store.activate(side)
              void store.reload(side)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M13 8a5 5 0 1 1-1.46-3.54" />
              <path d="M12 2.5v2.5H9.5" />
            </svg>
          </button>
          {gallery && (
            <input
              type="range"
              tabIndex={-1}
              className="panel-thumb-size"
              min={THUMB_MIN}
              max={THUMB_MAX}
              step={8}
              value={p.thumbSize}
              aria-label="Thumbnail size"
              title={`Thumbnail size: ${p.thumbSize} px (Ctrl+wheel)`}
              onMouseDown={(ev) => ev.stopPropagation()}
              onChange={(ev) => store.setThumbSize(Number(ev.target.value), side)}
              onMouseUp={() => store.setFocus('panel')}
            />
          )}
          <div className="panel-views" role="group" aria-label="View">
            {views.map((v) => (
              <button
                key={v.view}
                type="button"
                tabIndex={-1}
                className={`panel-tool${p.view === v.view ? ' is-on' : ''}`}
                aria-pressed={p.view === v.view}
                aria-label={v.label}
                title={v.title}
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={() => {
                  store.activate(side)
                  store.setView(v.view, side)
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  {v.icon}
                </svg>
              </button>
            ))}
          </div>
        </div>
      </header>
      {gallery ? (
        <GalleryPanel side={side} p={p} dropRow={dropRow} />
      ) : usage ? (
        <div className="panel-cols">
          {showIcons && <span />}
          {usageCol('name', 'Name', 'c-name')}
          <span className="panel-col c-bar" />
          <span className="panel-col c-pct">%</span>
          {usageCol('size', 'On disk', 'c-size')}
          <span className="panel-col c-files">Files</span>
        </div>
      ) : fmt ? (
        <div className="panel-cols">
          {showIcons && <span />}
          {fmt.columns.map((c, i) => (
            <span key={i} className={`panel-col fmt-col a-${c.align}`} title={c.label}>
              <span className="panel-col-label">{c.label}</span>
            </span>
          ))}
        </div>
      ) : (
        <div
          className="panel-cols"
          onContextMenu={(ev) => {
            ev.preventDefault()
            ev.stopPropagation()
            // Not in the middle of a drag.
            if (!store.cancelDrag) store.openColumnMenu(side, ev.clientX, ev.clientY)
          }}
        >
          {colDrag?.mark != null && <span className="panel-col-mark" style={{ left: colDrag.mark }} />}
          {showIcons && <span />}
          {cols.map((column) => {
            const { id, def: c } = column
            if (id === 'name') return col('name', 'Name')
            return (
              <div key={id} data-col={id} className={`panel-col-cell${colDrag?.id === id ? ' is-dragged' : ''}`} onMouseDown={(ev) => startMove(ev, id)}>
                {/* Beside the header's button, not in it: a drag that ends on the button must not click it. */}
                <span
                  className="panel-col-grip"
                  title="Drag to resize, double click to fit"
                  onMouseDown={(ev) => startResize(ev, id)}
                  onDoubleClick={() => fitColumns([column])}
                />
                {c ? (
                  <span
                    className={`panel-col plugin-col a-${c.align}${c.error ? ' has-error' : ''}`}
                    title={c.error ? `${c.name}: ${c.error}` : p.columnsCut ? `${c.name}: not computed for every item (too many, or too slow)` : c.name}
                  >
                    <span className="panel-col-label">{c.name}</span>
                  </span>
                ) : id === 'attr' ? (
                  <span className="c-attr">
                    <span className="panel-col-label">Attr</span>
                  </span>
                ) : (
                  col(id as SortKey, COLUMN_LABELS[id])
                )}
              </div>
            )
          })}
        </div>
      )}
      {!gallery && (
        <div ref={list} className="panel-list" onScroll={(ev) => setScrollTop(ev.currentTarget.scrollTop)}>
          <div style={{ height: p.entries.length * ROW, position: 'relative' }}>{rows}</div>
        </div>
      )}
      {dropRow !== null && (
        <div className={`drop-badge${dropMove ? ' is-move' : ''}`} aria-live="polite">
          {dropMove ? 'Move' : 'Copy'} to {dropRow >= 0 ? p.entries[dropRow]?.n : 'this folder'}
          {!dropMove && <span className="drop-hint"> · Shift: move</span>}
        </div>
      )}
      {p.quick && active && <QuickBox mode={p.quick.mode} text={p.quick.text} found={quickFound(p)} />}
      {usage && (
        <div className={`usage-progress${counting ? ' is-counting' : ''}`} aria-live="polite">
          <span className="usage-progress-text">{progressText(usage.ev)}</span>
          {counting && (
            <button
              type="button"
              tabIndex={-1}
              className="usage-stop"
              title="Stop counting (Esc): the sizes found so far stay"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() => store.stopUsage(side)}
            >
              Stop
            </button>
          )}
        </div>
      )}
      <footer className={`panel-status${selection ? ' has-selection' : ''}`} title={statusTitle(counts, selection)}>
        <span className="status-count">{countText(counts, selection)}</span>
        {sizeText(counts, selection) && <span className="status-size">{sizeText(counts, selection)}</span>}
        {p.status && (
          <span className="status-decor" title={p.statusTitle || undefined}>
            {p.status}
          </span>
        )}
        {counts.hidden > 0 && (
          <span className="status-hidden" title="Hidden items are not shown (Ctrl+H shows them)">
            {counts.hidden} hidden
          </span>
        )}
      </footer>
    </section>
  )
}

/** Filter: number of shown items; search: whether the text matches anything. */
function quickFound(p: { quick: { mode: QuickMode; text: string } | null; entries: Entry[] }): number {
  if (!p.quick) return 0
  const items = p.entries.filter((e) => e !== UP)
  if (p.quick.mode === 'filter') return items.length
  const re = quickPattern(p.quick.text, 'search')
  return re ? items.filter((e) => re.test(e.n)).length : items.length
}

/**
 * Quick filter (Ctrl+S) / quick search (Alt+<character>) box under the list. It owns the keyboard while open:
 * - filter: typing filters; Up/Down move the cursor; Enter keeps the filter; Esc clears it.
 * - search: typing jumps to the first match from the cursor; Up/Down jump to the previous/next match;
 *   Enter opens the item; Esc closes.
 */
function QuickBox({ mode, text, found }: { mode: QuickMode; text: string; found: number }): React.JSX.Element {
  const onKeyDown = (ev: React.KeyboardEvent<HTMLInputElement>): void => {
    const p = store.panel()
    let handled = true
    switch (ev.key) {
      case 'ArrowDown':
        if (mode === 'search') store.searchStep(1)
        else store.moveCursor(p.cursor + 1)
        break
      case 'ArrowUp':
        if (mode === 'search') store.searchStep(-1)
        else store.moveCursor(p.cursor - 1)
        break
      case 'Enter':
        store.closeQuick()
        if (mode === 'search') store.dispatch('open')
        break
      case 'Escape':
        store.closeQuick(true)
        break
      case 'Tab':
        store.closeQuick()
        break
      default:
        handled = false
    }
    // Ctrl+S again closes the box (the filter stays).
    if (!handled && ev.code === 'KeyS' && ev.ctrlKey && !ev.altKey) {
      store.closeQuick()
      handled = true
    }
    // Alt held while typing (Alt+R, Alt+E…) keeps adding to the text, as plain keys do.
    const alt = handled ? null : altSearchChar(ev)
    if (alt) {
      store.setQuickText(text + alt)
      handled = true
    }
    if (handled) {
      ev.preventDefault()
      ev.stopPropagation()
    }
  }
  const none = text !== '' && found === 0
  return (
    <div className={`quick-box${none ? ' is-none' : ''}`}>
      <span className="quick-label">{mode === 'filter' ? 'Filter' : 'Search'}</span>
      <input
        className="quick-input"
        autoFocus
        spellCheck={false}
        value={text}
        placeholder={mode === 'filter' ? 'text or mask: *.txt;*.md' : 'name start, * for anywhere'}
        onChange={(ev) => store.setQuickText(ev.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => store.closeQuick()}
      />
      {text !== '' && <span className="quick-count">{mode === 'filter' ? `${found} shown` : `${found} found`}</span>}
    </div>
  )
}

interface RowProps {
  side: Side
  index: number
  entry: Entry
  /** null = icons off; "up" = parent row; "" = no icon (yet); otherwise a data URL. */
  icon: string | null
  top: number
  isCursor: boolean
  isSelected: boolean
  /** Calculated folder size: undefined = not calculated, null = calculating. */
  dirSize: number | null | undefined
  renaming: boolean
  /** The PowerShell format view's columns: the row shows the entry's cells (Entry.f) instead. */
  format?: FormatColumn[]
  /** The format column holding the item's name: ".." goes there. */
  nameCol: number
  /** Can be dragged out (a file-system item, not ".."). */
  draggable: boolean
  /** Files dragged over this folder row would drop into it. */
  isDropTarget: boolean
  /** The normal view's columns, in order (lib/columns.ts); a plugin column shows the entry's cell (Entry.c). */
  columns: readonly PanelColumn[]
  /** The item's style (Set-PcColor rules and Register-PcColor scripts, lib/fileColors.ts). */
  fileStyle?: FileStyle
  /** The disk usage view's cells (#33). */
  usage?: UsageRow
}

/** A row's disk usage cells, as plain values (the row is memoized on them). */
interface UsageRow {
  size: string
  pct: string
  /** The bar's width, 0–1. */
  bar: number
  files: string
  counting: boolean
  title: string | undefined
}

function usageRow(e: Entry, level: Parameters<typeof usageCell>[1], max: number, total: number): UsageRow {
  const c = usageCell(e, level)
  return {
    size: c.size === null ? '' : formatSize(c.size),
    pct: percentText(c.size, total),
    bar: barShare(c.size, max),
    files: c.files === null ? '' : c.files.toLocaleString('en-US').replace(/,/g, ' '),
    counting: c.counting,
    title: cellTitle(c),
  }
}

const sameUsage = (a: UsageRow | undefined, b: UsageRow | undefined): boolean =>
  a === b ||
  (!!a && !!b && a.size === b.size && a.pct === b.pct && a.bar === b.bar && a.files === b.files && a.counting === b.counting && a.title === b.title)

function RowIcon({ icon }: { icon: string }): React.JSX.Element {
  if (icon === 'up')
    return (
      <svg className="c-icon icon-up" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 3 3.5 7.5h3V13h3V7.5h3z" fill="currentColor" />
      </svg>
    )
  if (!icon) return <span className="c-icon" />
  return <img className="c-icon" src={icon} alt="" draggable={false} />
}

/**
 * A folder's size: calculated (Space; null while it runs), else the one its listing gave (a plugin drive's folder
 * with a Length: a process with children in Proc:), else none (<DIR>).
 */
function folderSize(e: Entry, dirSizes: ReadonlyMap<string, number | null>): number | null | undefined {
  if (dirSizes.has(e.n)) return dirSizes.get(e.n)
  return e.s >= 0 ? e.s : undefined
}

function sizeCell(e: Entry, dirSize: number | null | undefined): React.JSX.Element | string {
  if (e === UP) return ''
  if (!e.d) return formatSize(e.s)
  if (dirSize === null) return <span className="size-pending" aria-label="calculating">…</span>
  if (dirSize === undefined) return <span className="size-dir">{'<DIR>'}</span>
  return formatSize(dirSize)
}

const Row = memo(function Row({
  side,
  index,
  entry: e,
  icon,
  top,
  isCursor,
  isSelected,
  dirSize,
  renaming,
  format,
  nameCol,
  draggable,
  isDropTarget,
  columns,
  usage,
  fileStyle,
}: RowProps) {
  const [base, ext] = splitExt(e)
  // A colour rule's style (Register-PcColor) on the name and extension; selection keeps its own colour (app.css).
  const fs = fileStyleProps(fileStyle)
  const cls =
    'row' +
    (e.d ? ' is-dir' : '') +
    (e.a.includes('h') || e.a.includes('s') ? ' is-hidden' : '') +
    (isCursor ? ' is-cursor' : '') +
    (isSelected ? ' is-selected' : '') +
    (isDropTarget ? ' is-drop-target' : '')
  return (
    <div
      className={cls}
      data-index={index}
      style={{ transform: `translateY(${top}px)` }}
      draggable={draggable && !renaming}
      onDragStart={(ev) => {
        // Main starts a Windows file drag instead of the HTML one.
        ev.preventDefault()
        store.startDrag(side, index)
      }}
      onMouseDown={(ev) => {
        ev.stopPropagation()
        if (ev.button === 0) store.clickRow(side, index, ev.ctrlKey, ev.shiftKey)
      }}
      onDoubleClick={() => store.dispatch('open')}
      onContextMenu={(ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        // Shift+right click: the Windows (Explorer) menu with its extended verbs, as in Explorer.
        if (ev.shiftKey) void store.openShellMenu(side, index, ev.clientX, ev.clientY, true)
        else void store.openContextMenu(side, index, ev.clientX, ev.clientY)
      }}
    >
      {renaming ? (
        <RenameInput name={e.n} />
      ) : usage ? (
        <>
          {icon !== null && <RowIcon icon={icon} />}
          <span className="c-name" onMouseEnter={(ev) => titleIfCut(ev.currentTarget, e === UP ? '..' : e.n)}>
            {e === UP ? '..' : e.n}
          </span>
          <span className={`c-bar${usage.counting ? ' is-counting' : ''}`} title={usage.title} aria-hidden="true">
            {e !== UP && <span className={e.d ? 'bar-dir' : 'bar-file'} style={{ width: `${usage.bar * 100}%` }} />}
          </span>
          <span className="c-pct">{usage.pct}</span>
          <span className="c-size" title={usage.title}>
            {usage.counting && !usage.size ? <span className="size-pending" aria-label="counting">…</span> : usage.size}
          </span>
          <span className="c-files">{usage.files}</span>
        </>
      ) : format ? (
        <>
          {icon !== null && <RowIcon icon={icon} />}
          {format.map((c, i) => {
            // $PSStyle's own styling (Entry.fa) shows as in the terminal; a name cell without any takes the colour rules.
            const sgr = e === UP ? '' : (e.fa?.[i] ?? '')
            const ruled = i === nameCol && !sgr && fs.className
            return (
            <span
              key={i}
              className={`c-fmt a-${c.align}${i === nameCol ? ' c-name' : ''}${ruled ? ` ${fs.className}` : ''}`}
              style={ruled ? (fs.style as React.CSSProperties | undefined) : undefined}
              onMouseEnter={(ev) => titleIfCut(ev.currentTarget)}
            >
              {e === UP ? (i === nameCol ? '..' : '') : sgr ? <SgrText text={sgr} /> : (e.f?.[i] ?? (i === nameCol ? e.n : ''))}
            </span>
            )
          })}
        </>
      ) : (
        <>
          {icon !== null && <RowIcon icon={icon} />}
          {columns.map((c) => {
            if (c.def)
              return (
                <span key={c.id} className={`c-plugin a-${c.def.align}`} onMouseEnter={(ev) => titleIfCut(ev.currentTarget)}>
                  {e === UP ? '' : (e.c?.[c.plugin] ?? '')}
                </span>
              )
            switch (c.id) {
              case 'name':
                // A cut name shows in full (extension included) as a tooltip.
                return (
                  <span
                    key={c.id}
                    className={`c-name ${fs.className}`}
                    style={fs.style as React.CSSProperties | undefined}
                    onMouseEnter={(ev) => titleIfCut(ev.currentTarget, e === UP ? '..' : e.n)}
                  >
                    {/* Without an Ext column (the user hid it) the name has its extension. */}
                    {e === UP ? '..' : e.d || !columns.some((x) => x.id === 'ext') ? e.n : base}
                  </span>
                )
              case 'ext':
                return (
                  <span key={c.id} className={`c-ext ${fs.className}`} style={fs.style as React.CSSProperties | undefined} onMouseEnter={(ev) => titleIfCut(ev.currentTarget)}>
                    {ext}
                  </span>
                )
              case 'size':
                return (
                  <span key={c.id} className="c-size" title={e === UP ? undefined : exactSize(e.d ? dirSize : e.s)}>
                    {sizeCell(e, dirSize)}
                  </span>
                )
              case 'time':
                return (
                  <span key={c.id} className="c-time">
                    {formatTime(e.m)}
                  </span>
                )
              default:
                return (
                  <span key={c.id} className="c-attr">
                    {e.a.replace('a', '')}
                  </span>
                )
            }
          })}
        </>
      )}
    </div>
  )
}, sameRow)

/** memo's comparison: shallow, except the usage cells, which are a new object every render. */
function sameRow(a: RowProps, b: RowProps): boolean {
  for (const k of Object.keys(a) as (keyof RowProps)[]) {
    if (k === 'usage') continue
    if (a[k] !== b[k]) return false
  }
  return Object.keys(a).length === Object.keys(b).length && sameUsage(a.usage, b.usage)
}

