// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { comboOptions, comboStart } from './lib/combo'

interface ComboProps {
  value: string
  options: readonly string[]
  onChange: (value: string) => void
  placeholder?: string
  accel?: string
  /** Draws each option in its own font (font pickers). */
  fontPreview?: boolean
  title?: string
  id?: string
  /** A name shown before an option, by option. */
  labels?: Readonly<Record<string, string>>
}

/**
 * A text field with a themed dropdown, in place of <input list> + <datalist>, whose popup is native and shows
 * only the options matching the current value. Any text may be typed; the button, Alt+Down or Down opens the
 * whole list, typing filters it (lib/combo.ts). Enter picks the highlighted option, Esc closes the list
 * without closing the dialog.
 */
export function Combo({ value, options, onChange, placeholder, accel, fontPreview, title, id, labels }: ComboProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState(false)
  const [active, setActive] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLSpanElement>(null)
  const shown = open ? comboOptions(options, value, typed) : []

  const show = (filter: boolean): void => {
    setTyped(filter)
    setOpen(true)
    setActive(comboStart(comboOptions(options, value, filter), value))
  }
  const pick = (o: string): void => {
    onChange(o)
    setOpen(false)
    input.current?.focus()
  }

  // The list lives in the top layer (popover), so the scrolling settings body cannot clip it: placed under
  // the field, or above it when there is no room below.
  const visible = open && shown.length > 0
  useLayoutEffect(() => {
    const el = list.current
    const field = root.current
    if (!visible || !el || !field) return
    if (!el.matches(':popover-open')) el.showPopover()
    const r = field.getBoundingClientRect()
    const below = window.innerHeight - r.bottom - 8
    const above = r.top - 8
    const up = below < 160 && above > below
    el.style.left = `${r.left}px`
    el.style.width = `${r.width}px`
    el.style.maxHeight = `${Math.max(80, Math.min(320, up ? above : below))}px`
    el.style.top = up ? 'auto' : `${r.bottom + 2}px`
    el.style.bottom = up ? `${window.innerHeight - r.top + 2}px` : 'auto'
  })

  // Keep the highlighted option in view.
  useLayoutEffect(() => {
    if (open && active >= 0) list.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  // A click anywhere else closes the list.
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent): void => {
      const t = e.target as Node
      if (!root.current?.contains(t) && !list.current?.contains(t)) setOpen(false)
    }
    window.addEventListener('mousedown', down, true)
    return () => window.removeEventListener('mousedown', down, true)
  }, [open])

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) return show(false)
      if (e.altKey) return setOpen(false)
      const n = shown.length
      if (n) setActive((a) => (e.key === 'ArrowDown' ? Math.min(n - 1, a + 1) : Math.max(0, a - 1)))
      return
    }
    if (!open) return
    if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault()
      const n = shown.length
      if (n) setActive((a) => (e.key === 'PageDown' ? Math.min(n - 1, a + 10) : Math.max(0, a - 10)))
    } else if (e.key === 'Enter' && active >= 0 && active < shown.length) {
      e.preventDefault()
      e.stopPropagation()
      pick(shown[active])
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
      }
      setOpen(false)
    }
  }

  return (
    <span ref={root} className={`combo${open ? ' is-open' : ''}`}>
      <input
        ref={input}
        id={id}
        className="input combo-input"
        data-accel={accel}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        placeholder={placeholder}
        title={title}
        value={value}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          onChange(e.target.value)
          setTyped(true)
          setOpen(true)
          setActive(comboOptions(options, e.target.value, true).length ? 0 : -1)
        }}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          if (!list.current?.contains(e.relatedTarget as Node | null)) setOpen(false)
        }}
      />
      <button
        type="button"
        className="combo-button"
        tabIndex={-1}
        aria-label="Show the list"
        // Keeps the focus in the field (its blur would close the list).
        onMouseDown={(e) => {
          e.preventDefault()
          if (open) setOpen(false)
          else {
            input.current?.focus()
            show(false)
          }
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      {visible && (
        <div
          ref={list}
          className="combo-list"
          role="listbox"
          popover="manual"
          // A press anywhere on the list, its scrollbar too, keeps the focus in the field: the field's blur
          // would close the list in the middle of scrolling.
          onMouseDown={(e) => e.preventDefault()}
        >
          {shown.map((o, i) => (
            <div
              key={o}
              role="option"
              aria-selected={i === active}
              className={`combo-option${i === active ? ' is-active' : ''}${o.toLowerCase() === value.trim().toLowerCase() ? ' is-current' : ''}`}
              style={fontPreview ? { fontFamily: `"${o.replace(/"/g, '')}", var(--font-sans)` } : undefined}
              onMouseDown={(e) => {
                e.preventDefault()
                pick(o)
              }}
              onMouseEnter={() => setActive(i)}
            >
              {labels?.[o] && <span className="combo-label">{labels[o]}</span>}
              {o}
            </div>
          ))}
        </div>
      )}
    </span>
  )
}
