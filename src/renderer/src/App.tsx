// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { commandsFor, contextKey, keyContextOf } from './lib/scope'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { Panel } from './Panel'
import { THEME, Terminal } from './Terminal'
import { AgentPane } from './AgentPane'
import { DialogHost } from './Dialogs'
import { ProgressStack } from './ProgressStack'
import { ContextMenu } from './ContextMenu'
import { GoToFile } from './GoToFile'
import { ListPopup } from './ListPopup'
import { TitleBar } from './TitleBar'
import { ACTION_TITLES, store } from './store'
import { useStore } from './useStore'
import { altSearchChar, chord, keyHints, printable } from './lib/keys'
import { fontStack, listMetrics, PANEL_SPLITTER, panelShare } from './lib/layout'
import { dateWidth } from './lib/entries'
import { windowTitle } from './lib/sessions'
import { panelsTakeFocus, trapFocus } from './lib/focusTrap'
import { applyAppTheme } from './lib/appTheme'
import { ansiVars, psSyntaxCss } from './lib/ansi'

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
  const panelSplit = useStore((s) => s.config.panelSplit)
  const agentDock = useStore((s) => s.config.agentDock)
  const agentSize = useStore((s) => s.config.agentSize)
  const termRowRef = useRef<HTMLDivElement>(null)
  const jobsOpen = useStore((s) => s.jobsOpen)
  const menuOpen = useStore((s) => s.contextMenu !== null)
  const listOpen = useStore((s) => s.list !== null || s.goto !== null)
  const dialogOpen = useStore((s) => s.dialog !== null)
  // The F-key bar follows the active panel (or list popup): scoped keys and their titles.
  useStore((s) => contextKey(keyContextOf(s)))
  const keyTitles = store.keyTitles
  const keysDef = useStore((s) => s.keysDef)
  const listFontFamily = useStore((s) => s.config.listFontFamily)
  const listFontSize = useStore((s) => s.config.listFontSize)
  const showIcons = useStore((s) => s.config.showIcons)
  const showFkeyBar = useStore((s) => s.config.showFkeyBar)
  const appTheme = useStore((s) => s.config.appTheme)
  const syntaxTheme = useStore((s) => s.config.syntaxTheme)
  const selectionColor = useStore((s) => s.config.selectionColor)
  const psColors = useStore((s) => s.psColors)
  const title = useStore((s) =>
    windowTitle({
      focus: s.focus,
      panelPath: s[s.active].path,
      sessionLocation: s.sessions.find((x) => x.id === s.activeSession)?.location ?? '',
      listTitle: s.list?.title || null,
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

  // Before the first paint, so a chosen theme does not flash the other one.
  useLayoutEffect(() => applyAppTheme(document.documentElement, appTheme), [appTheme])
  // Syntax colours of the F3 viewer and the agent pane (app.css `:root[data-syntax]`): the terminal's ANSI
  // palette as --ansi-N, and for the 'powershell' theme the session's PSReadLine colours as a rule of their own.
  useEffect(() => {
    document.documentElement.dataset.syntax = syntaxTheme
  }, [syntaxTheme])
  // Selected items' colour (app.css `--sel`, `--sel-soft`): a design-system tag colour. `data-sel` lets app.css swap
  // a plugin's file colour that is the same (`.fc-<tag>`), so an unselected file never looks selected.
  useEffect(() => {
    const s = document.documentElement.style
    s.setProperty('--sel', `var(--tag-${selectionColor})`)
    s.setProperty('--sel-soft', `var(--tag-${selectionColor}-soft)`)
    document.documentElement.dataset.sel = selectionColor
  }, [selectionColor])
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
      if (e.key === 'Escape' && store.cancelDrag) {
        e.preventDefault()
        e.stopPropagation()
        store.cancelDrag()
        return
      }
      const s = store.get()
      // The list popup (Show-PcList) and Go to file handle their own keys.
      if (s.dialog || s.jobsOpen || s.contextMenu || s.list || s.goto || s.focus !== 'panel') return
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

  // Tab and the focus stay in the open popup.
  useEffect(() => trapFocus(() => store.get()), [])

  // Back from another app (or restored from the taskbar): the panels show what changed meanwhile.
  useEffect(() => {
    const onFocus = (): void => store.reloadOnFocus()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // The window title follows the focused list, session or panel (`windowTitle`: "<location> - pwshCommander");
  // the native window follows document.title (platform/tauri.ts followTitle).
  useEffect(() => {
    document.title = title
  }, [title])

  // Panels own keyboard focus whenever the terminal does not (and no dialog, jobs dropdown, item menu or list
  // popup is open: a prompt returning focus to the panels must not take the keyboard from a plugin's form).
  useEffect(() => {
    if (focus !== 'panel' || dialogOpen || jobsOpen || menuOpen || listOpen) return
    const el = panelsRef.current
    if (el && panelsTakeFocus(el, document.activeElement)) el.focus()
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

  // The panels' widths: the splitter follows the pointer, and the share is saved on release. A press without
  // movement changes nothing (a double click, back to 50:50, starts with two).
  const startPanelDrag = (e: React.MouseEvent<HTMLElement>): void => {
    // Not a click on the panels: the keyboard stays where it is.
    e.preventDefault()
    e.stopPropagation()
    const panels = panelsRef.current
    if (e.button !== 0 || !panels) return
    const startX = e.clientX
    const grab = startX - e.currentTarget.getBoundingClientRect().left
    let moved = false
    const drag = (ev: MouseEvent, commit: boolean): void => {
      if (ev.clientX !== startX) moved = true
      if (!moved) return
      const r = panels.getBoundingClientRect()
      store.setPanelSplit(panelShare(ev.clientX, grab, r.left, r.width), commit)
    }
    const move = (ev: MouseEvent): void => drag(ev, false)
    const up = (ev: MouseEvent): void => {
      drag(ev, true)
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
      <TitleBar />

      <div
        ref={panelsRef}
        className="panels"
        tabIndex={-1}
        style={{ gridTemplateColumns: `minmax(0, ${panelSplit}fr) ${PANEL_SPLITTER}px minmax(0, ${1 - panelSplit}fr)` }}
        onMouseDown={() => store.setFocus('panel')}
      >
        <Panel side="left" />
        <div
          className="panel-splitter"
          onMouseDown={startPanelDrag}
          onDoubleClick={() => store.dispatch('equalPanels')}
          role="separator"
          aria-orientation="vertical"
          title="Drag to resize the panels, double click for 50:50"
        />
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
      <GoToFile />
      <ContextMenu />
      <DialogHost />
    </div>
  )
}
