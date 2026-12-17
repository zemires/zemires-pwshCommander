import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Entry, FormatColumn, PluginColumn } from '@shared/protocol'
import { store, type Side } from './store'
import { useStore } from './useStore'
import {
  UP,
  dateWidth,
  exactSize,
  formatBytes,
  formatNameColumn,
  formatSize,
  formatTime,
  quickPattern,
  splitExt,
  titleIfCut,
  type QuickMode,
  type SortKey,
} from './lib/entries'
import { getIcon, iconKey, useIconVersion } from './lib/icons'
import { formatColumns, listMetrics } from './lib/layout'
import { spaceLevel, spaceText, spaceTitle, usedShare } from './lib/diskSpace'
import { altSearchChar, keyHints } from './lib/keys'
import { dropEffectFor, splitDrop } from './lib/drop'

const OVERSCAN = 6

/** No plugin columns (one array, so memoized rows do not re-render). */
const NO_COLUMNS: PluginColumn[] = []

export function Panel({ side }: { side: Side }): React.JSX.Element {
  const p = useStore((s) => s[side])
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
  const metrics = listMetrics(fontSize, showIcons, extra, dateWidth())
  const ROW = metrics.row
  const nameCol = fmt ? formatNameColumn(fmt.columns, p.entries) : -1
  const list = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(400)
  // Drag and drop: rows drag out of file-system panels; files drop on a folder row (dropRow) or the panel
  // (dropRow -1). null = no drag over this panel.
  const [dropRow, setDropRow] = useState<number | null>(null)
  // Shift held while dragging over the panel: the drop moves.
  const [dropMove, setDropMove] = useState(false)
  const canDrag = p.provider === 'FileSystem'
  const canDrop = p.provider === 'FileSystem' || p.provider === 'Archive'

  /** The folder row under the pointer (index), or -1 for the panel's own folder. */
  const dropIndex = (target: EventTarget): number => {
    const row = (target as Element).closest?.('.row') as HTMLElement | null
    const i = row ? Number(row.dataset.index) : -1
    const e = p.entries[i]
    return e && e !== UP && e.d ? i : -1
  }
  const hasFiles = (ev: React.DragEvent): boolean => canDrop && ev.dataTransfer.types.includes('Files')
  const onDragOver = (ev: React.DragEvent): void => {
    if (!hasFiles(ev)) return
    const effect = dropEffectFor(ev.dataTransfer.effectAllowed, ev.shiftKey ? 'move' : 'copy')
    if (!effect) return
    ev.preventDefault()
    // Shift = move. The move cursor only where the source allows it (Explorer does); our own drags
    // (webContents.startDrag) allow copy/link only, so they keep the copy cursor (the badge says move).
    // A source that allows only move (some apps' documents) moves.
    ev.dataTransfer.dropEffect = effect
    const move = dropMoves(ev)
    const i = dropIndex(ev.target)
    if (i !== dropRow) setDropRow(i)
    if (move !== dropMove) setDropMove(move)
  }
  const onDragLeave = (ev: React.DragEvent): void => {
    if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setDropRow(null)
  }
  const onDrop = (ev: React.DragEvent): void => {
    setDropRow(null)
    if (!hasFiles(ev)) return
    ev.preventDefault()
    // Everything the event holds is read now: the paths arrive later.
    const files = Array.from(ev.dataTransfer.files)
    const i = dropIndex(ev.target)
    const into = i >= 0 ? p.entries[i].n : undefined
    const move = dropMoves(ev)
    void window.pc.pathsForFiles(files).then((found) => {
      // Files without a path are virtual (Outlook attachments): saved from their content.
      const { paths, virtual } = splitDrop(files, (f) => found[files.indexOf(f)] ?? '')
      store.dropFiles(side, paths, into, move, virtual)
    })
  }

  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setHeight(el.clientHeight)
      store.pageSize[side] = Math.max(1, Math.floor(el.clientHeight / ROW) - 1)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [side, ROW])

  // Keep the cursor row in view.
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const top = p.cursor * ROW
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + ROW > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW - el.clientHeight
  }, [p.cursor, p.entries, ROW])

  const first = Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN)
  const last = Math.min(p.entries.length, Math.ceil((scrollTop + height) / ROW) + OVERSCAN)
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
        columns={extra}
      />,
    )
  }

  // Status line, TC style.
  let selFiles = 0,
    selBytes = 0,
    files = 0,
    bytes = 0,
    dirs = 0,
    selDirs = 0
  // With a quick filter the totals count what it shows.
  for (const e of p.filter ? p.entries : p.raw) {
    if (e === UP) continue
    const sel = p.selected.has(e.n)
    if (e.d) {
      dirs++
      // Folder sizes calculated with Space count like TC: in the totals and the selection.
      const size = p.dirSizes.get(e.n) ?? 0
      bytes += size
      if (sel) {
        selDirs++
        selBytes += size
      }
    } else {
      files++
      bytes += e.s
      if (sel) {
        selFiles++
        selBytes += e.s
      }
    }
  }

  // Click: sort by the column (ascending); click the sorted column again to reverse it. Folders stay on top.
  const col = (k: SortKey, label: string): React.JSX.Element => {
    const on = p.sort.key === k
    return (
      <button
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

  const hints = keyHints(store.keymap)
  const driveKey = hints.get(side === 'left' ? 'drivesLeft' : 'drivesRight')
  const historyTitle = [
    `Folder history${hints.get('folderHistory') ? ` (${hints.get('folderHistory')})` : ''}`,
    hints.get('back') && `Back: ${hints.get('back')}`,
    hints.get('forward') && `Forward: ${hints.get('forward')}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const formatOn = p.view === 'format'
  const viewTitle = formatOn
    ? fmt
      ? `PowerShell format view${fmt.view ? ` "${fmt.view}"` : ''} of ${fmt.type}: click for the normal view`
      : p.format?.error
        ? `PowerShell format view failed: ${p.format.error}`
        : 'PowerShell format view (not available here): click for the normal view'
    : 'Switch to the PowerShell format view (Get-FormatData of the items’ type)'

  return (
    <section
      className={`panel${active ? ' is-active' : ''}${focused ? ' is-focused' : ''}${dropRow === -1 ? ' is-drop-target' : ''}`}
      data-side={side}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      style={
        fmt
          ? ({ '--cols': formatColumns(fmt.columns, fontSize, showIcons ? metrics.icon : null) } as React.CSSProperties)
          : extra.length > 0
            ? ({ '--cols': metrics.columns } as React.CSSProperties)
            : undefined
      }
      onMouseDown={() => store.activate(side)}
      onContextMenu={(ev) => ev.preventDefault()}
    >
      <header
        className="panel-path"
        title={p.path ? `${p.path}\nDouble click to copy the path` : undefined}
        onDoubleClick={(ev) => {
          // The header's buttons (drive, history, view…) keep their own clicks.
          if ((ev.target as Element).closest('button')) return
          store.copyPanelPath(side)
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
          <button
            type="button"
            tabIndex={-1}
            className={`panel-tool${formatOn ? ' is-on' : ''}`}
            aria-pressed={formatOn}
            aria-label="PowerShell format view"
            title={viewTitle}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => {
              store.activate(side)
              store.toggleView(side)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2" y="3" width="12" height="10" rx="1.5" />
              <path d="M2 6.5h12M6.5 6.5V13" />
            </svg>
          </button>
        </div>
      </header>
      {fmt ? (
        <div className="panel-cols">
          {showIcons && <span />}
          {fmt.columns.map((c, i) => (
            <span key={i} className={`panel-col fmt-col a-${c.align}`} title={c.label}>
              <span className="panel-col-label">{c.label}</span>
            </span>
          ))}
        </div>
      ) : (
        <div className="panel-cols">
          {showIcons && <span />}
          {col('name', 'Name')}
          {col('ext', 'Ext')}
          {extra.map((c, i) => (
            <span
              key={i}
              className={`panel-col plugin-col a-${c.align}${c.error ? ' has-error' : ''}`}
              title={c.error ? `${c.name}: ${c.error}` : p.columnsCut ? `${c.name}: not computed for every item (too many, or too slow)` : c.name}
            >
              <span className="panel-col-label">{c.name}</span>
            </span>
          ))}
          {col('size', 'Size')}
          {col('time', 'Date')}
          <span className="c-attr">Attr</span>
        </div>
      )}
      <div ref={list} className="panel-list" onScroll={(ev) => setScrollTop(ev.currentTarget.scrollTop)}>
        <div style={{ height: p.entries.length * ROW, position: 'relative' }}>{rows}</div>
      </div>
      {dropRow !== null && (
        <div className={`drop-badge${dropMove ? ' is-move' : ''}`} aria-live="polite">
          {dropMove ? 'Move' : 'Copy'} to {dropRow >= 0 ? p.entries[dropRow]?.n : 'this folder'}
          {!dropMove && <span className="drop-hint"> · Shift: move</span>}
        </div>
      )}
      {p.quick && active && <QuickBox mode={p.quick.mode} text={p.quick.text} found={quickFound(p)} />}
      <footer className="panel-status">
        {selFiles + selDirs > 0 ? (
          <>
            <strong>{formatBytes(selBytes)}</strong> B of {formatBytes(bytes)} B · <strong>{selFiles}</strong> of {files} files
            {selDirs > 0 && (
              <>
                , <strong>{selDirs}</strong> of {dirs} dirs
              </>
            )}{' '}
            selected
          </>
        ) : (
          <>
            {files} files, {dirs} dirs · {formatBytes(bytes)} B
          </>
        )}
      </footer>
    </section>
  )
}

/** Whether a drop on a panel moves: Shift held, or a source that allows nothing but a move. */
function dropMoves(ev: React.DragEvent): boolean {
  return ev.shiftKey || dropEffectFor(ev.dataTransfer.effectAllowed, 'copy') === 'move'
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
  /** Plugin columns (normal view): the row shows the entry's cells (Entry.c) after Ext. */
  columns?: PluginColumn[]
}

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
}: RowProps) {
  const [base, ext] = splitExt(e)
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
        else store.openContextMenu(side, index, ev.clientX, ev.clientY)
      }}
    >
      {renaming ? (
        <RenameInput name={e.n} />
      ) : format ? (
        <>
          {icon !== null && <RowIcon icon={icon} />}
          {format.map((c, i) => (
            <span key={i} className={`c-fmt a-${c.align}${i === nameCol ? ' c-name' : ''}`} onMouseEnter={(ev) => titleIfCut(ev.currentTarget)}>
              {e === UP ? (i === nameCol ? '..' : '') : (e.f?.[i] ?? (i === nameCol ? e.n : ''))}
            </span>
          ))}
        </>
      ) : (
        <>
          {icon !== null && <RowIcon icon={icon} />}
          {/* A cut name shows in full (extension included) as a tooltip. */}
          <span className="c-name" onMouseEnter={(ev) => titleIfCut(ev.currentTarget, e === UP ? '..' : e.n)}>
            {e === UP ? '[..]' : e.d ? `[${e.n}]` : base}
          </span>
          <span className="c-ext" onMouseEnter={(ev) => titleIfCut(ev.currentTarget)}>
            {ext}
          </span>
          {columns?.map((c, i) => (
            <span key={i} className={`c-plugin a-${c.align}`} onMouseEnter={(ev) => titleIfCut(ev.currentTarget)}>
              {e === UP ? '' : (e.c?.[i] ?? '')}
            </span>
          ))}
          <span className="c-size" title={e === UP ? undefined : exactSize(e.d ? dirSize : e.s)}>
            {sizeCell(e, dirSize)}
          </span>
          <span className="c-time">{formatTime(e.m)}</span>
          <span className="c-attr">{e.a.replace('a', '')}</span>
        </>
      )}
    </div>
  )
})

function RenameInput({ name }: { name: string }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    const dot = name.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : name.length)
  }, [name])
  return (
    <input
      ref={ref}
      className="rename-input"
      defaultValue={name}
      spellCheck={false}
      onMouseDown={(ev) => ev.stopPropagation()}
      onKeyDown={(ev) => {
        ev.stopPropagation()
        if (ev.key === 'Enter') store.commitRename(ev.currentTarget.value.trim())
        else if (ev.key === 'Escape') store.cancelRename()
      }}
      onBlur={() => store.cancelRename()}
    />
  )
}
