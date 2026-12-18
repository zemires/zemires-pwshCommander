import { useMemo } from 'react'
import { ACTION_TITLES, store } from './store'
import { useStore } from './useStore'
import { keyHints } from './lib/keys'
import { isAiIcon, tidyToolbar, toolbarIcon, toolbarTip } from './lib/toolbar'

/** The title bar's toolbar: keys.ps1's Add-PcToolbarItem entries, as icons, icons and text, or text. */
export function Toolbar(): React.JSX.Element | null {
  const style = useStore((s) => s.config.toolbarStyle)
  // keysDef changes with every keys.ps1 load that changes the keymap, so the key hints follow it.
  const keysDef = useStore((s) => s.keysDef)
  const items = useMemo(() => tidyToolbar(keysDef?.toolbar ?? []), [keysDef])
  const hints = keyHints(store.keymap)
  if (style === 'hidden' || items.length === 0) return null

  return (
    <nav
      className={`toolbar toolbar-${style}`}
      aria-label="Toolbar"
      onContextMenu={(e) => {
        e.preventDefault()
        store.openToolbarMenu(e.clientX, e.clientY)
      }}
    >
      {items.map((it, i) => {
        if (it.separator) return <span key={`sep${i}`} className="toolbar-sep" role="separator" />
        const icon = toolbarIcon(it)
        const tip = toolbarTip(it, it.action ? ACTION_TITLES[it.action] : undefined, it.action ? hints.get(it.action) : undefined)
        return (
          <button
            key={`${it.title}:${i}`}
            className={`toolbar-item${style !== 'text' && isAiIcon(icon) ? ' is-ai' : ''}`}
            title={tip}
            aria-label={style === 'icon' ? (it.title ?? undefined) : undefined}
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => store.runBinding(it)}
          >
            {style !== 'text' &&
              ('glyph' in icon ? (
                <span className="toolbar-glyph" aria-hidden="true">
                  {icon.glyph}
                </span>
              ) : (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d={icon.path} />
                </svg>
              ))}
            {style !== 'icon' && <span className="toolbar-label">{it.title}</span>}
          </button>
        )
      })}
    </nav>
  )
}
