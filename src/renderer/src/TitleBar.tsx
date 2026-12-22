// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useState } from 'react'
import type { WindowAction } from '@shared/ipc'
import { JobsButton } from './Jobs'
import { Toolbar } from './Toolbar'
import { store } from './store'
import { useStore } from './useStore'
import { titleLocation } from './lib/sessions'
import { EVALUATION_DAYS, LICENSING_URL, licenceState } from '@shared/licence'
import icon from './design-system/assets/zemires_icon.svg'

const noFocus = (e: React.MouseEvent): void => e.preventDefault()

function Svg({ d, width = 1.8 }: { d: string; width?: number }): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

const control = (action: WindowAction): Promise<boolean> =>
  window.pc.windowControl(action).catch((e: unknown) => {
    console.warn('window:', e)
    return false
  })

/**
 * The window's only title bar (the native one is off, `decorations: false`): the app icon, the toolbar, the
 * focused location in the free space (which drags the window; a double click maximizes), the session's
 * state, the state chips, jobs, settings and the window buttons. When the window narrows the location goes
 * first, then toolbar items move into the toolbar's » menu; the right-hand side stays.
 */
export function TitleBar(): React.JSX.Element {
  const ready = useStore((s) => s.ready)
  const busy = useStore((s) => s.busy)
  const psVersion = useStore((s) => s.psVersion)
  const admin = useStore((s) => s.admin)
  const update = useStore((s) => s.update)
  const skippedUpdate = useStore((s) => s.config.skippedUpdate)
  // Business use after the evaluation (#57): a discreet chip, nothing more. Read at every render, so a run
  // that spans the last day shows it from the next render on.
  const unlicensed = useStore((s) => licenceState(s.config, new Date(), s.licence).kind === 'unlicensed')
  const location = useStore((s) =>
    titleLocation({
      focus: s.focus,
      panelPath: s[s.active].path,
      sessionLocation: s.sessions.find((x) => x.id === s.activeSession)?.location ?? '',
      listTitle: s.list?.title || null,
    }),
  )
  const [maximized, setMaximized] = useState(false)
  const [inactive, setInactive] = useState(!document.hasFocus())

  // The maximize button shows restore while maximized: asked again whenever the page's size changes.
  useEffect(() => {
    const ask = (): void => void control('state').then(setMaximized)
    ask()
    window.addEventListener('resize', ask)
    const on = (): void => setInactive(false)
    const off = (): void => setInactive(true)
    window.addEventListener('focus', on)
    window.addEventListener('blur', off)
    return () => {
      window.removeEventListener('resize', ask)
      window.removeEventListener('focus', on)
      window.removeEventListener('blur', off)
    }
  }, [])

  // The free space moves the window (Windows' own move loop: Aero Snap works); a double click maximizes.
  const onDragDown = (e: React.MouseEvent): void => {
    if (e.button !== 0) return
    e.preventDefault()
    if (e.detail === 2) void control('maximize').then(setMaximized)
    else void control('drag')
  }

  const state = !ready ? 'starting' : busy ? 'running' : 'idle'
  const version = psVersion ? psVersion.split('.').slice(0, 2).join('.') : ''

  return (
    <header
      className={`topbar${inactive ? ' is-inactive' : ''}`}
      // Windows' window menu (Restore, Move, Size, Minimize, Maximize, Close), as on a native title bar; the
      // toolbar keeps its own menu.
      onContextMenu={(e) => {
        e.preventDefault()
        void control('menu')
      }}
    >
      <button className="topbar-app" title="About pwshCommander" tabIndex={-1} onMouseDown={noFocus} onClick={() => store.dispatch('about')}>
        <img src={icon} alt="pwshCommander" className="topbar-icon" />
      </button>
      <Toolbar />
      <div className="topbar-drag" onMouseDown={onDragDown}>
        <span className="topbar-location" dir="rtl">
          {/* The bidi marks keep a path's own order while it is cut at the start. */}
          <bdi>{location}</bdi>
        </span>
      </div>
      <span
        className={`topbar-status is-${state}`}
        title={`PowerShell ${psVersion || ''} · ${state === 'starting' ? 'starting' : state === 'running' ? 'running a command' : 'idle'}`}
      >
        <span className="dot" />
        {version && <span className="topbar-version">{version}</span>}
      </span>
      {admin && (
        <button
          className="topbar-button topbar-admin"
          title="Administrator helper running: Invoke-PcAdmin runs commands elevated without a UAC prompt. Click to stop it."
          aria-label="Administrator helper running"
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => store.dispatch('stopAdmin')}
        >
          <Svg d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" width={2} />
        </button>
      )}
      {unlicensed && (
        <button
          className="topbar-licence"
          title={`pwshCommander is set to use at work and the ${EVALUATION_DAYS}-day evaluation has ended: use at work needs a business licence. Click for licences and prices; register a key with "Register licence key…" (F1), and Settings → General changes how you use it.`}
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => void window.pc.openUrl(LICENSING_URL)}
        >
          Unlicensed
        </button>
      )}
      {update.status === 'ready' && (
        <button
          className="topbar-update"
          title={`pwshCommander ${update.version} has been downloaded. Click to restart and install it (quitting installs it too).`}
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => store.dispatch('installUpdate')}
        >
          <Svg d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5" width={2} />
          <span className="topbar-update-text">Restart</span>
        </button>
      )}
      {update.status === 'available' && update.version !== skippedUpdate && (
        <button
          className="topbar-update"
          title={`pwshCommander ${update.version} is available. Click to download and install it.`}
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => store.askUpdate()}
        >
          <Svg d="M12 3v12M7 10l5 5 5-5M5 21h14" width={2} />
          <span className="topbar-update-text">{update.version}</span>
        </button>
      )}
      {update.status === 'downloading' && (
        <button
          className="topbar-updating"
          title={`Downloading pwshCommander ${update.version}`}
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => store.askUpdate()}
        >
          ↓ {update.percent}%
        </button>
      )}
      <JobsButton />
      <button className="topbar-button" title="Settings (Ctrl+,)" aria-label="Settings" tabIndex={-1} onMouseDown={noFocus} onClick={() => store.dispatch('settings')}>
        <Svg d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
      </button>
      <div className="window-buttons">
        <button className="window-button" title="Minimize" aria-label="Minimize" tabIndex={-1} onMouseDown={noFocus} onClick={() => void control('minimize')}>
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 5.5h10" />
          </svg>
        </button>
        <button
          className="window-button"
          title={maximized ? 'Restore' : 'Maximize'}
          aria-label={maximized ? 'Restore' : 'Maximize'}
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => void control('maximize').then(setMaximized)}
        >
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d={maximized ? 'M0.5 2.5h7v7h-7zM2.5 2.5V0.5h7v7h-2' : 'M0.5 0.5h9v9h-9z'} />
          </svg>
        </button>
        <button className="window-button is-close" title="Close" aria-label="Close" tabIndex={-1} onMouseDown={noFocus} onClick={() => void control('close')}>
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" />
          </svg>
        </button>
      </div>
    </header>
  )
}
