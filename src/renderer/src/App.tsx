import { useEffect, useRef } from 'react'
import { Panel } from './Panel'
import { Terminal } from './Terminal'
import { DialogHost } from './Dialogs'
import { JobsButton } from './Jobs'
import { ProgressStack } from './ProgressStack'
import { store } from './store'
import { useStore } from './useStore'
import { altSearchChar, chord, printable } from './lib/keys'
import { fontStack, listMetrics } from './lib/layout'
import icon from './design-system/assets/zemires_icon.svg'

const FKEYS: [string, string, string][] = [
  ['F3', 'View', 'view'],
  ['F4', 'Edit', 'edit'],
  ['F5', 'Copy', 'copy'],
  ['F6', 'Move', 'move'],
  ['F7', 'NewFolder', 'mkdir'],
  ['F8', 'Delete', 'delete'],
  ['Ctrl+O', 'Terminal', 'toggleTerminal'],
  ['Ctrl+⇧+P', 'Commands', 'commandPalette'],
]

export function App(): React.JSX.Element {
  const focus = useStore((s) => s.focus)
  const terminalHeight = useStore((s) => s.terminalHeight)
  const ready = useStore((s) => s.ready)
  const busy = useStore((s) => s.busy)
  const psVersion = useStore((s) => s.psVersion)
  const message = useStore((s) => s.message)
  const jobsOpen = useStore((s) => s.jobsOpen)
  const listFontFamily = useStore((s) => s.config.listFontFamily)
  const listFontSize = useStore((s) => s.config.listFontSize)
  const showIcons = useStore((s) => s.config.showIcons)
  const panelsRef = useRef<HTMLDivElement>(null)
  const m = listMetrics(listFontSize, showIcons)
  const listVars = {
    '--cols': m.columns,
    '--row-h': `${m.row}px`,
    '--icon': `${m.icon}px`,
    '--list-size': `${m.fontSize}px`,
    '--list-font': fontStack(listFontFamily, 'var(--font-sans)'),
  } as React.CSSProperties

  // One central keymap for the panels. The terminal handles its own keys (see Terminal.tsx).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const s = store.get()
      if (s.dialog || s.jobsOpen || s.focus !== 'panel') return
      // The rename field and the quick filter/search box handle their own keys.
      if (s[s.active].renaming || s[s.active].quick) return
      const c = chord(e)
      if (!c) return
      const action = store.keymap.get(c)
      if (action) {
        e.preventDefault()
        e.stopPropagation()
        store.dispatch(action)
        return
      }
      // Alt+<character> not bound to an action: quick search starting with that character.
      const alt = altSearchChar(e)
      if (alt) {
        e.preventDefault()
        e.stopPropagation()
        store.openQuick('search', alt)
        return
      }
      const ch = printable(e)
      if (ch) {
        e.preventDefault()
        store.typeToTerminal(ch)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // Panels own keyboard focus whenever the terminal does not (and the jobs dropdown is closed).
  useEffect(() => {
    if (focus === 'panel' && !jobsOpen) panelsRef.current?.focus()
  }, [focus, jobsOpen])

  const startDrag = (e: React.MouseEvent): void => {
    e.preventDefault()
    const move = (ev: MouseEvent): void => store.setTerminalHeight(1 - ev.clientY / window.innerHeight)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <div
      className="app"
      style={{ ...listVars, gridTemplateRows: `auto minmax(0, ${1 - terminalHeight}fr) 5px minmax(0, ${terminalHeight}fr) auto` }}
    >
      <div className="topbar">
        <img src={icon} alt="" className="topbar-icon" />
        <span className="topbar-title">pwshCommander</span>
        <span className="topbar-spacer" />
        {message && <span className="topbar-message">{message}</span>}
        <span className={`topbar-status${busy ? ' is-busy' : ''}${ready ? '' : ' is-off'}`}>
          <span className="dot" />
          {!ready ? 'starting pwsh…' : busy ? 'running' : `pwsh ${psVersion}`}
        </span>
        <JobsButton />
        <button
          className="topbar-button"
          title="Settings (Ctrl+,)"
          aria-label="Settings"
          tabIndex={-1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => store.dispatch('settings')}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
          </svg>
        </button>
      </div>

      <div
        ref={panelsRef}
        className="panels"
        tabIndex={-1}
        onMouseDown={() => store.setFocus('panel')}
      >
        <Panel side="left" />
        <Panel side="right" />
      </div>

      <div className="splitter" onMouseDown={startDrag} role="separator" aria-orientation="horizontal" />

      <Terminal />

      <nav className="fkeys">
        {FKEYS.map(([key, label, action]) => (
          <button key={action} className="fkey" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => store.dispatch(action)}>
            <kbd>{key}</kbd>
            {label}
          </button>
        ))}
      </nav>

      <ProgressStack />
      <DialogHost />
    </div>
  )
}
