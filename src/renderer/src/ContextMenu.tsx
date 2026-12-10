import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { store, type ContextMenuState } from './store'
import { useStore } from './useStore'

/** The item menu from keys.ps1 (Add-PcMenuItem): right click on a row, Shift+F10 or the menu key. */
export function ContextMenu(): React.JSX.Element | null {
  const menu = useStore((s) => s.contextMenu)
  return menu ? <MenuBox menu={menu} /> : null
}

function MenuBox({ menu }: { menu: ContextMenuState }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  const runnable = menu.items.map((it, i) => (it.separator ? -1 : i)).filter((i) => i >= 0)
  const [index, setIndex] = useState(runnable[0] ?? -1)
  const [pos, setPos] = useState({ left: menu.x, top: menu.y })

  // Keep it inside the window: flip left / up when it would overflow.
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const left = menu.x + r.width > window.innerWidth - 4 ? Math.max(4, menu.x - r.width) : menu.x
    const top = menu.y + r.height > window.innerHeight - 4 ? Math.max(4, menu.y - r.height) : menu.y
    setPos({ left, top })
    el.focus()
  }, [menu])

  // Click elsewhere, or the window losing focus, closes it.
  useEffect(() => {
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
  }, [])

  const run = (i: number): void => {
    const it = menu.items[i]
    store.closeContextMenu()
    it?.run?.()
  }
  const step = (d: 1 | -1): void => {
    if (runnable.length === 0) return
    const k = runnable.indexOf(index)
    setIndex(runnable[(k + d + runnable.length) % runnable.length])
  }

  return (
    <div
      ref={root}
      className="ctx-menu"
      role="menu"
      tabIndex={-1}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') step(1)
        else if (e.key === 'ArrowUp') step(-1)
        else if (e.key === 'Home') setIndex(runnable[0] ?? -1)
        else if (e.key === 'End') setIndex(runnable[runnable.length - 1] ?? -1)
        else if (e.key === 'Enter' && index >= 0) run(index)
        else if (e.key === 'Escape' || e.key === 'Tab' || (e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') store.closeContextMenu()
        else {
          // First letter jumps to the next entry starting with it.
          const ch = e.key.length === 1 ? e.key.toLowerCase() : ''
          const next = ch ? runnable.find((i) => i > index && menu.items[i].label.toLowerCase().startsWith(ch)) ?? runnable.find((i) => menu.items[i].label.toLowerCase().startsWith(ch)) : undefined
          if (next === undefined) return
          setIndex(next)
        }
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {menu.items.map((it, i) =>
        it.separator ? (
          <div key={i} className="ctx-sep" role="separator" />
        ) : (
          <div
            key={i}
            role="menuitem"
            className={`ctx-item${i === index ? ' is-current' : ''}`}
            onMouseEnter={() => setIndex(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run(i)}
          >
            <span className="ctx-label">{it.label}</span>
            {it.hint && <kbd className="ctx-hint">{it.hint}</kbd>}
          </div>
        ),
      )}
    </div>
  )
}
