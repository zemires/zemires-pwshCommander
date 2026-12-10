import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Entry } from '@shared/protocol'
import { store, type Side } from './store'
import { useStore } from './useStore'
import { UP, formatBytes, formatSize, formatTime, splitExt, type SortKey } from './lib/entries'
import { getIcon, iconKey, useIconVersion } from './lib/icons'
import { listMetrics } from './lib/layout'

const OVERSCAN = 6

export function Panel({ side }: { side: Side }): React.JSX.Element {
  const p = useStore((s) => s[side])
  const active = useStore((s) => s.active === side)
  const focused = useStore((s) => s.active === side && s.focus === 'panel' && s.dialog === null)
  const fontSize = useStore((s) => s.config.listFontSize)
  const showIcons = useStore((s) => s.config.showIcons)
  useIconVersion()
  const ROW = listMetrics(fontSize, showIcons).row
  const list = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(400)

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
        dirSize={e.d ? p.dirSizes.get(e.n) : undefined}
        renaming={p.renaming && i === p.cursor}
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
  for (const e of p.raw) {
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

  const sortMark = (k: SortKey): string => (p.sort.key === k ? (p.sort.desc ? ' ↓' : ' ↑') : '')

  return (
    <section className={`panel${active ? ' is-active' : ''}${focused ? ' is-focused' : ''}`} onMouseDown={() => store.activate(side)}>
      <header className="panel-path" title={p.path}>
        <span className="panel-provider">{p.provider === 'FileSystem' ? '' : p.provider}</span>
        <span className="panel-path-text">{p.path || '…'}</span>
        {p.loading && <span className="panel-loading" aria-label="loading" />}
      </header>
      <div className="panel-cols">
        {showIcons && <span />}
        <span className="c-name">Name{sortMark('name')}</span>
        <span className="c-ext">Ext{sortMark('ext')}</span>
        <span className="c-size">Size{sortMark('size')}</span>
        <span className="c-time">Date{sortMark('time')}</span>
        <span className="c-attr">Attr</span>
      </div>
      <div ref={list} className="panel-list" onScroll={(ev) => setScrollTop(ev.currentTarget.scrollTop)}>
        <div style={{ height: p.entries.length * ROW, position: 'relative' }}>{rows}</div>
      </div>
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

function sizeCell(e: Entry, dirSize: number | null | undefined): React.JSX.Element | string {
  if (e === UP) return ''
  if (!e.d) return formatSize(e.s)
  if (dirSize === null) return <span className="size-pending" aria-label="calculating">…</span>
  if (dirSize === undefined) return <span className="size-dir">{'<DIR>'}</span>
  return formatSize(dirSize)
}

const Row = memo(function Row({ side, index, entry: e, icon, top, isCursor, isSelected, dirSize, renaming }: RowProps) {
  const [base, ext] = splitExt(e)
  const cls =
    'row' +
    (e.d ? ' is-dir' : '') +
    (e.a.includes('h') || e.a.includes('s') ? ' is-hidden' : '') +
    (isCursor ? ' is-cursor' : '') +
    (isSelected ? ' is-selected' : '')
  return (
    <div
      className={cls}
      style={{ transform: `translateY(${top}px)` }}
      onMouseDown={(ev) => {
        ev.stopPropagation()
        if (ev.button === 0) store.clickRow(side, index, ev.ctrlKey)
        else if (ev.button === 2) store.clickRow(side, index, true)
      }}
      onDoubleClick={() => store.dispatch('open')}
      onContextMenu={(ev) => ev.preventDefault()}
    >
      {renaming ? (
        <RenameInput name={e.n} />
      ) : (
        <>
          {icon !== null && <RowIcon icon={icon} />}
          <span className="c-name">{e === UP ? '..' : e.d ? e.n : base}</span>
          <span className="c-ext">{ext}</span>
          <span className="c-size">{sizeCell(e, dirSize)}</span>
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
