// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { store, type ContextMenuItem } from './store'
import { useStore } from './useStore'

/** The item menu from keys.ps1 (Add-PcMenuItem): right click on a row, Shift+F10 or the menu key. */
export function ContextMenu(): React.JSX.Element | null {
  const menu = useStore((s) => s.contextMenu)
  return menu ? <MenuBox items={menu.items} x={menu.x} y={menu.y} altX={menu.x} depth={0} highlight onBack={() => store.closeContextMenu()} /> : null
}

interface MenuBoxProps {
  items: ContextMenuItem[]
  /** Where the top-left corner goes. */
  x: number
  y: number
  /** Where the right edge goes when the menu does not fit to the right (a submenu: the parent's left edge). */
  altX: number
  depth: number
  /** Start with the first entry current (opened from the keyboard). */
  highlight: boolean
  /** Closes this level: the whole menu at the top, the submenu below it. */
  onBack: () => void
}

/** One level of the menu; a submenu (an entry with children) opens as another MenuBox to its side. */
function MenuBox({ items, x, y, altX, depth, highlight, onBack }: MenuBoxProps): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  const rows = useRef<(HTMLDivElement | null)[]>([])
  const runnable = items.map((it, i) => (it.separator ? -1 : i)).filter((i) => i >= 0)
  const [index, setIndex] = useState(highlight ? (runnable[0] ?? -1) : -1)
  const [pos, setPos] = useState({ left: x, top: y })
  const [open, setOpen] = useState<{ i: number; x: number; y: number; altX: number; keyboard: boolean } | null>(null)

  // Keep it inside the window: flip left / up when it would overflow.
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const left = x + r.width > window.innerWidth - 4 ? Math.max(4, altX - r.width) : x
    const top = y + r.height > window.innerHeight - 4 ? Math.max(4, window.innerHeight - 4 - r.height) : y
    setPos({ left, top })
    el.focus()
  }, [items, x, y, altX])

  // Click elsewhere, or the window losing focus, closes it.
  useEffect(() => {
    if (depth > 0) return
    const onDown = (e: MouseEvent): void => {
      if (!(e.target as Element).closest('.ctx-menu')) store.closeContextMenu()
    }
    const onBlur = (): void => store.closeContextMenu()
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [depth])

  const openSub = (i: number, keyboard: boolean): void => {
    const r = rows.current[i]?.getBoundingClientRect()
    if (!r) return
    setOpen({ i, x: r.right - 2, y: r.top - 5, altX: r.left + 2, keyboard })
  }
  const run = (i: number, keyboard: boolean): void => {
    const it = items[i]
    if (!it) return
    if (it.children) return openSub(i, keyboard)
    store.closeContextMenu()
    it.run?.()
  }
  const step = (d: 1 | -1): void => {
    if (runnable.length === 0) return
    const k = runnable.indexOf(index)
    setIndex(k < 0 ? (d === 1 ? runnable[0] : runnable[runnable.length - 1]) : runnable[(k + d + runnable.length) % runnable.length])
    setOpen(null)
  }

  return (
    <>
      <div
        ref={root}
        className="ctx-menu"
        role="menu"
        tabIndex={-1}
        style={{ left: pos.left, top: pos.top, zIndex: 60 + depth }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') step(1)
          else if (e.key === 'ArrowUp') step(-1)
          else if (e.key === 'Home') setIndex(runnable[0] ?? -1)
          else if (e.key === 'End') setIndex(runnable[runnable.length - 1] ?? -1)
          else if ((e.key === 'Enter' || e.key === 'ArrowRight') && index >= 0 && items[index]?.children) openSub(index, true)
          else if (e.key === 'Enter' && index >= 0) run(index, true)
          else if ((e.key === 'ArrowLeft' || e.key === 'Escape') && depth > 0) onBack()
          else if (e.key === 'Escape' || e.key === 'Tab' || (e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') store.closeContextMenu()
          else {
            // First letter jumps to the next entry starting with it.
            const ch = e.key.length === 1 ? e.key.toLowerCase() : ''
            const next = ch ? (runnable.find((i) => i > index && items[i].label.toLowerCase().startsWith(ch)) ?? runnable.find((i) => items[i].label.toLowerCase().startsWith(ch))) : undefined
            if (next === undefined) {
              e.stopPropagation()
              return
            }
            setIndex(next)
            setOpen(null)
          }
          e.preventDefault()
          e.stopPropagation()
        }}
      >
        {items.map((it, i) =>
          it.separator ? (
            <div key={i} className="ctx-sep" role="separator" />
          ) : (
            <div
              key={i}
              ref={(el) => {
                rows.current[i] = el
              }}
              role="menuitem"
              aria-haspopup={it.children ? 'menu' : undefined}
              aria-expanded={it.children ? open?.i === i : undefined}
              className={`ctx-item${i === index ? ' is-current' : ''}${it.children && open?.i === i ? ' is-open' : ''}`}
              onMouseEnter={() => {
                setIndex(i)
                if (it.children) {
                  if (open?.i !== i) openSub(i, false)
                } else if (open) {
                  setOpen(null)
                  root.current?.focus()
                }
              }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => run(i, false)}
            >
              <span className="ctx-label">{it.label}</span>
              {it.hint && <kbd className="ctx-hint">{it.hint}</kbd>}
              {it.children && <span className="ctx-arrow" aria-hidden="true">▸</span>}
            </div>
          ),
        )}
      </div>
      {open && items[open.i]?.children && (
        <MenuBox
          items={items[open.i].children!}
          x={open.x}
          y={open.y}
          altX={open.altX}
          depth={depth + 1}
          highlight={open.keyboard}
          onBack={() => {
            setOpen(null)
            root.current?.focus()
          }}
        />
      )}
    </>
  )
}
