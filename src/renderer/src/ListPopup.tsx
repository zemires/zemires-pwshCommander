// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FileStyle, FormatColumn, ListItem } from '@shared/protocol'
import { store } from './store'
import { useStore } from './useStore'
import { exactSize, formatSize, formatTime, itemProvider, listShowsFolder, splitExt, splitPath, titleIfCut } from './lib/entries'
import { getIcon, iconKey, useIconVersion } from './lib/icons'
import { formatColumns, listMetrics } from './lib/layout'
import { chord, keyHints } from './lib/keys'
import { fileStyleProps } from './lib/decorations'
import { SgrText } from './SgrText'

const OVERSCAN = 6

/** Columns without a format view: like the panels' normal view, plus the folder. */
const PLAIN: FormatColumn[] = [
  { label: 'Name', width: 0, align: 'left' },
  { label: 'Ext', width: 6, align: 'left' },
  { label: 'Size', width: 9, align: 'right' },
  { label: 'Date', width: 16, align: 'right' },
]
const FOLDER: FormatColumn = { label: 'Folder', width: 0, align: 'left' }

/** Keys the popup understands even when keys.ps1 binds them to nothing. */
const FALLBACK: Record<string, string> = {
  Up: 'cursorUp',
  Down: 'cursorDown',
  PageUp: 'pageUp',
  PageDown: 'pageDown',
  Home: 'home',
  End: 'end',
  'Shift+PageUp': 'selectPageUp',
  'Shift+PageDown': 'selectPageDown',
  'Shift+Home': 'selectHome',
  'Shift+End': 'selectEnd',
  Enter: 'open',
  Ins: 'toggleSelect',
  Space: 'toggleSelect',
  F3: 'view',
  F4: 'edit',
  F5: 'copy',
  F6: 'move',
  F8: 'delete',
  Del: 'delete',
  'Shift+F8': 'deletePermanent',
  'Shift+Del': 'deletePermanent',
}

/**
 * Show-PcList: a collection as an item list over the panels (Find Files shows $found in it). Columns come
 * from the items' format data; the panel commands (open, view, edit, copy, move, delete, the Windows
 * menu) act on the items' full paths, and $sel/$selPaths/$cur are the popup's items while it is open.
 */
export function ListPopup(): React.JSX.Element | null {
  const l = useStore((s) => s.list)
  const covered = useStore((s) => s.dialog !== null || s.contextMenu !== null)
  const fontSize = useStore((s) => s.config.listFontSize)
  const showIcons = useStore((s) => s.config.showIcons)
  // Colour rules (Set-PcColor) come with the key mappings.
  useStore((s) => s.keysDef)
  useIconVersion()
  const m = listMetrics(fontSize, showIcons)
  const ROW = m.row
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(400)

  const items = l?.items
  const format = l?.format && l.format.columns.length > 0 ? l.format : null
  const folder = useMemo(() => (items ? listShowsFolder(items) : false), [items])
  const columns = useMemo(() => [...(format ? format.columns : PLAIN), ...(folder ? [FOLDER] : [])], [format, folder])

  // Keyboard focus while open, and back after a dialog (viewer, copy, delete) on top of it closes.
  const open = l !== null
  useEffect(() => {
    if (open && !covered) root.current?.focus()
  }, [open, covered])

  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setHeight(el.clientHeight)
      store.listPage = Math.max(1, Math.floor(el.clientHeight / ROW) - 1)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [open, ROW])

  // Keep the cursor row in view.
  const cursor = l?.cursor ?? 0
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const top = cursor * ROW
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + ROW > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW - el.clientHeight
  }, [cursor, items, ROW])

  if (!l) return null

  const onKeyDown = (ev: React.KeyboardEvent): void => {
    const s = store.get()
    if (s.dialog || s.contextMenu) return
    ev.stopPropagation()
    const c = chord(ev.nativeEvent)
    if (c === 'Esc') {
      ev.preventDefault()
      store.closeList()
      return
    }
    if (c === 'Ctrl+Enter') {
      ev.preventDefault()
      store.listGoTo()
      return
    }
    // The list's own keys (Show-PcList -Actions) come before the keymap.
    const own = s.list?.actions.get(c)
    if (own) {
      ev.preventDefault()
      store.listRunAction(own)
      return
    }
    const action = store.keymap.get(c)
    if ((action && store.listAction(action)) || (FALLBACK[c] && store.listAction(FALLBACK[c]))) ev.preventDefault()
  }

  const hints = keyHints(store.keymap)
  const hint = (action: string, fallback: string): string => hints.get(action) ?? fallback
  const first = Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN)
  const last = Math.min(l.items.length, Math.ceil((scrollTop + height) / ROW) + OVERSCAN)
  const rows: React.JSX.Element[] = []
  for (let i = first; i < last; i++) {
    const it = l.items[i]
    // Each item's colour rules resolve in its own folder and provider, as they would in a panel showing it.
    const [itemDir] = it.p ? splitPath(it.p) : ['']
    const fileStyle = store.fileStyler.styleOf(it, { provider: (it.p && itemProvider(it.p, l.provider)) || l.provider, path: itemDir })
    rows.push(
      <Row
        key={i}
        index={i}
        item={it}
        provider={l.provider}
        format={!!format}
        folder={folder}
        columns={columns}
        icons={showIcons}
        top={i * ROW}
        isCursor={i === l.cursor}
        isSelected={l.selected.has(i)}
        fileStyle={fileStyle}
      />,
    )
  }
  return (
    <div
      className="overlay list-overlay"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) store.closeList()
      }}
    >
      <div
        ref={root}
        className="list-popup"
        role="dialog"
        aria-label={l.title}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        style={{ '--cols': formatColumns(columns, fontSize, showIcons ? m.icon : null) } as React.CSSProperties}
      >
        <header className="list-head">
          <span className="list-title">{l.title}</span>
          <span className="list-count">
            {l.items.length} {l.items.length === 1 ? 'item' : 'items'}
            {l.selected.size > 0 && `, ${l.selected.size} selected`}
          </span>
          <button type="button" className="list-close" tabIndex={-1} aria-label="Close" title="Close (Esc)" onClick={() => store.closeList()}>
            ×
          </button>
        </header>
        <div className="panel-cols">
          {showIcons && <span />}
          {columns.map((c, i) => (
            <span key={i} className={`panel-col fmt-col a-${c.align}`} title={c.label}>
              <span className="panel-col-label">{c.label}</span>
            </span>
          ))}
        </div>
        <div ref={list} className="panel-list list-rows" onScroll={(ev) => setScrollTop(ev.currentTarget.scrollTop)}>
          {l.items.length === 0 ? (
            <p className="list-empty">No items.</p>
          ) : (
            <div style={{ height: l.items.length * ROW, position: 'relative' }}>{rows}</div>
          )}
        </div>
        <footer className="list-foot">
          {[...l.actions].map(([chord, a]) => (
            <span key={chord} className="list-foot-action">
              <kbd>{chord}</kbd> {a.title}
            </span>
          ))}
          <span><kbd>{hint('open', 'Enter')}</kbd> open</span>
          <span><kbd>Ctrl+Enter</kbd> go to file</span>
          <span><kbd>{hint('view', 'F3')}</kbd> view</span>
          <span><kbd>{hint('edit', 'F4')}</kbd> edit</span>
          <span><kbd>{hint('copy', 'F5')}</kbd> copy</span>
          <span><kbd>{hint('move', 'F6')}</kbd> move</span>
          <span><kbd>{hint('delete', 'F8')}</kbd> delete</span>
          <span><kbd>{hint('toggleSelect', 'Ins')}</kbd> select</span>
          <span><kbd>Esc</kbd> close</span>
        </footer>
      </div>
    </div>
  )
}

interface RowProps {
  index: number
  item: ListItem
  provider: string
  format: boolean
  folder: boolean
  columns: FormatColumn[]
  icons: boolean
  top: number
  isCursor: boolean
  isSelected: boolean
  /** The item's style (Set-PcColor rules, lib/fileColors.ts) on its name (and extension). */
  fileStyle?: FileStyle
}

function Row({ index, item: it, provider, format, folder, columns, icons, top, isCursor, isSelected, fileStyle }: RowProps): React.JSX.Element {
  const [dir, leaf] = it.p ? splitPath(it.p) : ['', it.n]
  let icon: string | null = null
  if (icons) {
    const req = it.p ? iconKey({ ...it, n: leaf || it.n }, dir, itemProvider(it.p, provider) || provider) : null
    icon = req ? (getIcon(req) ?? '') : ''
  }
  const cells: string[] = format
    ? columns.map((c, i) => (c === FOLDER ? dir : (it.f?.[i] ?? '')))
    : (() => {
        const [base, ext] = splitExt({ ...it, n: leaf || it.n })
        return [it.d ? leaf || it.n : base, ext, it.d ? '<DIR>' : it.s >= 0 ? formatSize(it.s) : '', formatTime(it.m), ...(folder ? [dir] : [])]
      })()
  // Format views whose name column is empty for this item (another type): its name.
  if (format) {
    const nameCol = columns.findIndex((c) => /name/i.test(c.label))
    if (nameCol >= 0 && !cells[nameCol]) cells[nameCol] = leaf || it.n
  }
  // The name (and in the plain view the extension) takes the item's style.
  const fs = fileStyleProps(fileStyle)
  const nameCell = format ? columns.findIndex((c) => /name/i.test(c.label)) : 0
  // $PSStyle's own styling of a format cell (Entry.fa) shows as in the terminal, and wins over the rules.
  const sgr = (i: number): string => (format && columns[i] !== FOLDER ? (it.fa?.[i] ?? '') : '')
  const styled = (i: number): boolean => !!fileStyle && !sgr(i) && (i === nameCell || (!format && i === 1))
  const cls = 'row' + (it.d ? ' is-dir' : '') + (isCursor ? ' is-cursor' : '') + (isSelected ? ' is-selected' : '')
  // The plain view's Size column has the exact size as its tooltip; other cells show their text when cut.
  const sizeTitle = !format && !it.d ? exactSize(it.s) : undefined
  return (
    <div
      className={cls}
      style={{ transform: `translateY(${top}px)` }}
      title={it.p || undefined}
      onMouseDown={(ev) => {
        if (ev.button === 0) store.listClick(index, ev.ctrlKey, ev.shiftKey)
      }}
      onDoubleClick={() => store.listAction('open')}
      onContextMenu={(ev) => {
        ev.preventDefault()
        const l = store.get().list
        if (l && !l.selected.has(index)) store.setList({ cursor: index, selected: new Set() })
        // A list with actions shows them (and the Windows menu as an entry); Shift+right click is the Windows menu.
        if (l && l.actions.size > 0 && !ev.shiftKey) store.listActionsMenu(ev.clientX, ev.clientY)
        else void store.listShellMenu(ev.clientX, ev.clientY, ev.shiftKey)
      }}
    >
      {icon !== null && (icon ? <img className="c-icon" src={icon} alt="" draggable={false} /> : <span className="c-icon" />)}
      {cells.map((text, i) => (
        <span
          key={i}
          className={`c-fmt a-${columns[i]?.align ?? 'left'}${/name/i.test(columns[i]?.label ?? '') ? ' c-name' : ''}${columns[i] === FOLDER ? ' c-folder' : ''}${styled(i) && fs.className ? ` ${fs.className}` : ''}`}
          style={styled(i) ? (fs.style as React.CSSProperties | undefined) : undefined}
          title={columns[i] === PLAIN[2] ? sizeTitle : undefined}
          onMouseEnter={columns[i] === PLAIN[2] ? undefined : (ev) => titleIfCut(ev.currentTarget, !format && i === 0 ? leaf || it.n : undefined)}
        >
          {sgr(i) ? <SgrText text={sgr(i)} /> : text}
        </span>
      ))}
    </div>
  )
}
