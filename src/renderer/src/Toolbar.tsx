// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PcToolbarItem } from '@shared/protocol'
import { ACTION_TITLES, store } from './store'
import { useStore } from './useStore'
import { keyHints } from './lib/keys'
import { isAiIcon, tidyToolbar, toolbarIconFor, toolbarPressed, toolbarTip, type ToolbarIcon, type ToolbarState } from './lib/toolbar'

function Icon({ icon }: { icon: ToolbarIcon }): React.JSX.Element {
  return 'glyph' in icon ? (
    <span className="toolbar-glyph" aria-hidden="true">
      {icon.glyph}
    </span>
  ) : (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={icon.path} />
    </svg>
  )
}

/**
 * The title bar's toolbar: keys.ps1's Add-PcToolbarItem entries, as icons, icons and text, or text. The
 * agent's buttons keep their label in the icon style. Items that do not fit wrap out of the one-line bar
 * (hidden) and are offered by the » button at its end, in order.
 */
export function Toolbar(): React.JSX.Element | null {
  const style = useStore((s) => s.config.toolbarStyle)
  // keysDef changes with every keys.ps1 load that changes the keymap, so the key hints follow it.
  const keysDef = useStore((s) => s.keysDef)
  const showHidden = useStore((s) => s.config.showHidden)
  const agentOpen = useStore((s) => s.config.agentDock !== 'hidden')
  const items = useMemo(() => tidyToolbar(keysDef?.toolbar ?? []), [keysDef])
  const hints = keyHints(store.keymap)
  const nav = useRef<HTMLElement>(null)
  // Index of the first item that wrapped out of view, or -1 when all fit.
  const [cut, setCut] = useState(-1)

  useLayoutEffect(() => {
    const el = nav.current
    if (!el) return
    const measure = (): void => {
      // Wrapped items sit below the bar's one line (separators are shorter and centred: compare with its bottom).
      const bottom = el.getBoundingClientRect().bottom
      setCut([...el.children].findIndex((k) => k.getBoundingClientRect().top >= bottom))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [items, style, showHidden, agentOpen])

  if (style === 'hidden' || items.length === 0) return null
  const state: ToolbarState = { showHidden, agentOpen }
  const tipOf = (it: PcToolbarItem): string =>
    toolbarTip(it, it.action ? ACTION_TITLES[it.action] : undefined, it.action ? hints.get(it.action) : undefined)
  const hidden = cut < 0 ? [] : items.slice(cut).filter((it) => !it.separator)

  return (
    <>
      <nav
        ref={nav}
        className={`toolbar toolbar-${style}`}
        aria-label="Toolbar"
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          store.openToolbarMenu(e.clientX, e.clientY)
        }}
      >
        {items.map((it, i) => {
          if (it.separator) return <span key={`sep${i}`} className="toolbar-sep" role="separator" />
          const icon = toolbarIconFor(it, state)
          const ai = style !== 'text' && isAiIcon(icon)
          const pressed = toolbarPressed(it, state)
          const label = style !== 'icon' || ai
          return (
            <button
              key={`${it.title}:${i}`}
              className={`toolbar-item${ai ? ' is-ai' : ''}${pressed ? ' is-on' : ''}`}
              title={tipOf(it)}
              aria-label={label ? undefined : (it.title ?? undefined)}
              aria-pressed={pressed ?? undefined}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => store.runBinding(it)}
            >
              {style !== 'text' && <Icon icon={icon} />}
              {label && <span className="toolbar-label">{style === 'icon' ? (it.title ?? '').replace(/…$/, '') : it.title}</span>}
            </button>
          )
        })}
      </nav>
      {hidden.length > 0 && (
        <button
          className="toolbar-item toolbar-more"
          title="More toolbar buttons"
          aria-label="More toolbar buttons"
          tabIndex={-1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            store.set({
              contextMenu: {
                x: r.left,
                y: r.bottom + 2,
                items: hidden.map((it) => ({ label: it.title ?? '', hint: it.action ? hints.get(it.action) : undefined, run: () => store.runBinding(it) })),
              },
            })
          }}
        >
          »
        </button>
      )}
    </>
  )
}
