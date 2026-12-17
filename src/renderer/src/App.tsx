import { commandsFor, contextKey, keyContextOf } from './lib/scope'
import { useEffect, useRef } from 'react'
import { Panel } from './Panel'
import { THEME, Terminal } from './Terminal'
import { AgentPane } from './AgentPane'
import { DialogHost } from './Dialogs'
import { JobsButton } from './Jobs'
import { ProgressStack } from './ProgressStack'
import { ContextMenu } from './ContextMenu'
import { ListPopup } from './ListPopup'
import { Toolbar } from './Toolbar'
import { ACTION_TITLES, store } from './store'
import { useStore } from './useStore'
import { altSearchChar, chord, keyHints, printable } from './lib/keys'
import { fontStack, listMetrics } from './lib/layout'
import { dateWidth } from './lib/entries'
import { windowTitle } from './lib/sessions'
import { ansiVars, psSyntaxCss } from './lib/ansi'
import { EVALUATION_DAYS, LICENSING_URL, licenceState } from '@shared/licence'
import icon from './design-system/assets/zemires_icon.svg'

/** Short F-key bar labels of UI actions; others use Set-PcKey -Title, the command title or ACTION_TITLES. */
const FKEY_LABELS: Record<string, string> = {
  view: 'View',
  edit: 'Edit',
  copy: 'Copy',
  move: 'Move',
  mkdir: 'NewFolder',
  delete: 'Delete',
  reread: 'Reread',
  rename: 'Rename',
  commandPalette: 'Commands',
}

/** F1, F3–F8 as keys.ps1 binds them, then the app keys (Commands only when F1 is not the palette already). */
function fkeys(titles: ReadonlyMap<string, string>, commands: { name: string; title?: string | null }[]): [string, string, string][] {
  const out: [string, string, string][] = []
  for (const n of [1, 3, 4, 5, 6, 7, 8]) {
    const key = `F${n}`
    const action = store.keymap.get(key)
    if (!action) continue
    const cmd = commands.find((c) => c.name === action)
    const label = titles.get(key) || FKEY_LABELS[action] || cmd?.title || cmd?.name || ACTION_TITLES[action] || 'PowerShell'
    out.push([key, label, action])
  }
  out.push(['Ctrl+O', 'Terminal', 'toggleTerminal'])
  // The key keys.ps1 binds to a new session (Ctrl+N by default); the button works without one too.
  const newKey = keyHints(store.keymap).get('newSession')
  out.push([newKey ?? '', 'New tab', 'newSession'])
  if (store.keymap.get('F1') !== 'commandPalette') out.push(['Ctrl+⇧+P', 'Commands', 'commandPalette'])
  return out
}

export function App(): React.JSX.Element {
  const focus = useStore((s) => s.focus)
  const terminalHeight = useStore((s) => s.terminalHeight)
  const agentDock = useStore((s) => s.config.agentDock)
  const agentSize = useStore((s) => s.config.agentSize)
  const termRowRef = useRef<HTMLDivElement>(null)
  const ready = useStore((s) => s.ready)
  const busy = useStore((s) => s.busy)
  const admin = useStore((s) => s.admin)
  const update = useStore((s) => s.update)
  const skippedUpdate = useStore((s) => s.config.skippedUpdate)
  // Business use after the evaluation (#57): a discreet chip, nothing more. Read at every render, so a run
  // that spans the last day shows it from the next render on.
  const unlicensed = useStore((s) => licenceState(s.config, new Date(), s.licence).kind === 'unlicensed')
  const psVersion = useStore((s) => s.psVersion)
  const message = useStore((s) => s.message)
  const jobsOpen = useStore((s) => s.jobsOpen)
  const menuOpen = useStore((s) => s.contextMenu !== null)
  const listOpen = useStore((s) => s.list !== null)
  const dialogOpen = useStore((s) => s.dialog !== null)
  // The F-key bar follows the active panel (or list popup): scoped keys and their titles.
  useStore((s) => contextKey(keyContextOf(s)))
  const keyTitles = store.keyTitles
  const keysDef = useStore((s) => s.keysDef)
  const listFontFamily = useStore((s) => s.config.listFontFamily)
  const listFontSize = useStore((s) => s.config.listFontSize)
  const showIcons = useStore((s) => s.config.showIcons)
  const showFkeyBar = useStore((s) => s.config.showFkeyBar)
  const syntaxTheme = useStore((s) => s.config.syntaxTheme)
  const psColors = useStore((s) => s.psColors)
  const title = useStore((s) =>
    windowTitle({
      focus: s.focus,
      panelPath: s[s.active].path,
      sessionLocation: s.sessions.find((x) => x.id === s.activeSession)?.location ?? '',
      listTitle: s.list?.title || null,
      home: store.home,
    }),
  )
  const panelsRef = useRef<HTMLDivElement>(null)
  useStore((s) => s.dateFormat)
  const m = listMetrics(listFontSize, showIcons, [], dateWidth())
  const listVars = {
    '--cols': m.columns,
    '--row-h': `${m.row}px`,
    '--icon': `${m.icon}px`,
    '--list-size': `${m.fontSize}px`,
    '--list-font': fontStack(listFontFamily, 'var(--font-sans)'),
  } as React.CSSProperties

  // Syntax colours of the F3 viewer and the agent pane (app.css `:root[data-syntax]`): the terminal's ANSI
  // palette as --ansi-N, and for the 'powershell' theme the session's PSReadLine colours as a rule of their own.
  useEffect(() => {
    document.documentElement.dataset.syntax = syntaxTheme
  }, [syntaxTheme])
  useEffect(() => {
    for (const [k, v] of Object.entries(ansiVars(THEME))) document.documentElement.style.setProperty(k, v)
  }, [])
  useEffect(() => {
    let el = document.getElementById('ps-syntax') as HTMLStyleElement | null
    if (!el) {
      el = document.createElement('style')
      el.id = 'ps-syntax'
      document.head.append(el)
    }
    el.textContent = psColors ? psSyntaxCss(psColors) : ''
  }, [psColors])

  // One central keymap for the panels. The terminal handles its own keys (see Terminal.tsx).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const s = store.get()
      // The list popup (Show-PcList) handles its own keys.
      if (s.dialog || s.jobsOpen || s.contextMenu || s.list || s.focus !== 'panel') return
      // Keys typed in the terminal are the terminal's (+ - * among them), whatever the focus state says.
      if (e.target instanceof Element && e.target.closest('.terminal-host')) return
      // The rename field and the quick filter/search box handle their own keys.
      if (s[s.active].renaming || s[s.active].quick) return
      const c = chord(e)
      if (!c) return
      // Keys bound to a plain character (+ - *) still type it while the command line holds text, as in TC.
      const action = c.length === 1 && store.commandLinePending ? undefined : store.keymap.get(c)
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

  // Back from another app (or restored from the taskbar): the panels show what changed meanwhile.
  useEffect(() => {
    const onFocus = (): void => store.reloadOnFocus()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // The window title follows the focused list, session or panel (`windowTitle`); Electron follows
  // document.title.
  useEffect(() => {
    document.title = title
  }, [title])

  // Panels own keyboard focus whenever the terminal does not (and no dialog, jobs dropdown, item menu or list
  // popup is open: a prompt returning focus to the panels must not take the keyboard from a plugin's form).
  useEffect(() => {
    if (focus === 'panel' && !dialogOpen && !jobsOpen && !menuOpen && !listOpen) panelsRef.current?.focus()
  }, [focus, dialogOpen, jobsOpen, menuOpen, listOpen])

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

  // The agent pane's size: a share of the terminal row (width when docked right, height when below).
  const startAgentDrag = (e: React.MouseEvent): void => {
    e.preventDefault()
    const row = termRowRef.current
    if (!row) return
    const fraction = (ev: MouseEvent): number => {
      const r = row.getBoundingClientRect()
      return agentDock === 'bottom' ? (r.bottom - ev.clientY) / r.height : (r.right - ev.clientX) / r.width
    }
    const move = (ev: MouseEvent): void => store.setAgentSize(fraction(ev))
    const up = (ev: MouseEvent): void => {
      store.setAgentSize(fraction(ev), true)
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
        <Toolbar />
        <span className="topbar-spacer" />
        {message && <span className="topbar-message">{message}</span>}
        <span className={`topbar-status${busy ? ' is-busy' : ''}${ready ? '' : ' is-off'}`}>
          <span className="dot" />
          {!ready ? 'starting pwsh…' : busy ? 'running' : `pwsh ${psVersion}`}
        </span>
        {admin && (
          <button
            className="topbar-admin"
            title="The administrator helper is running: Invoke-PcAdmin runs commands elevated without a UAC prompt. Click to stop it."
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => store.dispatch('stopAdmin')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
            Admin
          </button>
        )}
        {unlicensed && (
          <button
            className="topbar-licence"
            title={`pwshCommander is set to use at work and the ${EVALUATION_DAYS}-day evaluation has ended: use at work needs a business licence. Click for licences and prices; register a key with "Register licence key…" (F1), and Settings → General changes how you use it.`}
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void window.pc.openUrl(LICENSING_URL)}
          >
            Unlicensed – business use
          </button>
        )}
        {update.status === 'ready' && (
          <button
            className="topbar-update"
            title={`pwshCommander ${update.version} has been downloaded. Click to restart and install it (quitting installs it too).`}
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => store.dispatch('installUpdate')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
              <path d="M21 3v5h-5" />
            </svg>
            Update {update.version} · Restart
          </button>
        )}
        {update.status === 'available' && update.version !== skippedUpdate && (
          <button
            className="topbar-update"
            title={`pwshCommander ${update.version} is available. Click to download and install it.`}
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => store.askUpdate()}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3v12" />
              <path d="m7 10 5 5 5-5" />
              <path d="M5 21h14" />
            </svg>
            Update {update.version}
          </button>
        )}
        {update.status === 'downloading' && (
          <button
            className="topbar-updating"
            title={`Downloading pwshCommander ${update.version}`}
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => store.askUpdate()}
          >
            Update {update.version} {update.percent}%
          </button>
        )}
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

      <div ref={termRowRef} className={`term-row dock-${agentDock}`} style={{ '--agent-share': `${agentSize * 100}%` } as React.CSSProperties}>
        <Terminal />
        {agentDock !== 'hidden' && (
          <>
            <div
              className="agent-splitter"
              onMouseDown={startAgentDrag}
              role="separator"
              aria-orientation={agentDock === 'bottom' ? 'horizontal' : 'vertical'}
            />
            <AgentPane />
          </>
        )}
      </div>

      {showFkeyBar && (
        <nav className="fkeys">
          {fkeys(keyTitles, commandsFor(keysDef?.commands ?? [], store.keyContext)).map(([key, label, action]) => (
            <button key={`${key}:${action}`} className="fkey" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => store.dispatch(action)}>
              {key && <kbd>{key}</kbd>}
              {label}
            </button>
          ))}
        </nav>
      )}

      <ProgressStack />
      <ListPopup />
      <ContextMenu />
      <DialogHost />
    </div>
  )
}
