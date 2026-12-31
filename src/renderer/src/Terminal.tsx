// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef } from 'react'
import { Terminal as XTerm, type ILink } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { store } from './store'
import { useStore } from './useStore'
import { BusyStrip } from './BusyStrip'
import { popupOpen } from './lib/focusTrap'
import { chord, keyHints, terminalKeyAction } from './lib/keys'
import { fontStack } from './lib/layout'
import { tabTitle } from './lib/sessions'
import { dropText } from './lib/terminalDrop'
import { TOOLBAR_ICONS } from './lib/toolbar'
import { THEME } from './lib/theme'
import { COLS_DEBOUNCE_MS, planResize } from './lib/terminalResize'
import { cellRange, findUrls } from './lib/terminalLinks'

export { THEME }

// Installed Nerd Font variants supply prompt glyphs (oh-my-posh, starship) after the chosen font.
export const FALLBACK =
  '"CaskaydiaCove Nerd Font", "CaskaydiaCove NF", "CaskaydiaMono Nerd Font", "Cascadia Code NF", "Cascadia Mono", "Cascadia Code", Consolas, monospace'

/** The default terminal font: ships with Windows 11 (and Windows Terminal). */
export const DEFAULT_TERMINAL_FONT = 'Cascadia Mono'

interface FontOptions {
  fontFamily: string
  fontSize: number
  lineHeight: number
  fontWeight: 300 | 'normal'
}

/**
 * "" = Cascadia Mono. "Caskaydia Cove" is the design system's variable webfont, which is not in the
 * repository: where a local copy sits in design-system/fonts it loads and is used at weight 300.
 */
function fontOptions(family: string, fontSize: number, lineHeight: number): FontOptions {
  const f = family.trim() || DEFAULT_TERMINAL_FONT
  return { fontFamily: fontStack(f, FALLBACK), fontSize, lineHeight, fontWeight: /^["']?caskaydia cove["']?$/i.test(f) ? 300 : 'normal' }
}

/** Wait for a web font so xterm measures the right cell size. Installed fonts resolve immediately. */
async function loadFont(o: FontOptions): Promise<void> {
  await document.fonts.load(`${o.fontWeight === 300 ? 300 : 400} ${o.fontSize}px ${o.fontFamily}`).catch(() => undefined)
}

const noFocus =(e: React.MouseEvent): void => e.preventDefault()

function PlusIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

function AgentIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
      <path d={TOOLBAR_ICONS.agent} />
    </svg>
  )
}

function CloseIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <path d="M7 7l10 10M17 7L7 17" />
    </svg>
  )
}

/**
 * The terminal area: one xterm per pwsh session, stacked (only the active one visible, the others keep
 * their size and scrollback). With two or more sessions a tab bar shows above; with one, a "+" floats in
 * the top-right corner so the tab bar costs no space until it is needed.
 */
export function Terminal(): React.JSX.Element {
  const sessions = useStore((s) => s.sessions)
  const activeSession = useStore((s) => s.activeSession)
  const focus = useStore((s) => s.focus)
  const errorHint = useStore((s) => s.config.agent.errorHint)
  // The agent button shows while the pane is closed; its tooltip names the key keys.ps1 binds to it.
  const agentClosed = useStore((s) => s.config.agentDock === 'hidden')
  useStore((s) => s.keysDef)
  const agentKey = keyHints(store.keymap).get('toggleAgent')
  const agentTitle = `Open the agent${agentKey ? ` (${agentKey})` : ''}`
  const tabs = sessions.length > 1
  // "Ask agent" after a failed command (Settings → Agent: "Offer help…"); it goes once used or at the next prompt.
  const failed = sessions.find((s) => s.id === activeSession)
  const askError = errorHint && failed?.lastError && !failed.errorAsked && !failed.busy ? failed.lastError : null
  const newButton = (
    <button
      className="term-new"
      title="New PowerShell session"
      aria-label="New PowerShell session"
      tabIndex={-1}
      onMouseDown={noFocus}
      onClick={() => void store.newSession()}
    >
      <PlusIcon />
    </button>
  )

  const agentButton = agentClosed && (
    <button
      className="term-new term-agent"
      title={agentTitle}
      aria-label={agentTitle}
      tabIndex={-1}
      onMouseDown={noFocus}
      onClick={() => store.toggleAgent()}
    >
      <AgentIcon />
    </button>
  )

  return (
    <div className={`terminal-area${focus === 'terminal' ? ' is-focused' : ''}${tabs ? ' has-tabs' : ''}`}>
      {tabs && (
        <div className="term-tabs" role="tablist">
          {sessions.map((s) => {
            const label = tabTitle(s, store.home)
            const isActive = s.id === activeSession
            return (
              <div
                key={s.key}
                role="tab"
                aria-selected={isActive}
                className={`term-tab${isActive ? ' is-active' : ''}${s.busy ? ' is-busy' : ''}`}
                title={s.location || 'pwsh'}
                onMouseDown={(e) => {
                  e.preventDefault()
                  if (e.button === 1) store.closeSession(s.id)
                  else if (e.button === 0) store.switchSession(s.id)
                }}
              >
                {s.busy && <span className="term-tab-dot" />}
                <span className="term-tab-label">{label}</span>
                <button
                  className="term-tab-close"
                  title="Close session"
                  aria-label="Close session"
                  tabIndex={-1}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                  }}
                  onClick={() => store.closeSession(s.id)}
                >
                  <CloseIcon />
                </button>
              </div>
            )
          })}
          {agentButton}
          {newButton}
        </div>
      )}
      <div className="terminal-host" onMouseDown={() => store.setFocus('terminal')}>
        {!tabs && agentButton}
        {!tabs && newButton}
        {askError && (
          <button
            className={`term-error-chip${tabs ? '' : agentClosed ? ' beside-agent' : ' beside-new'}`}
            title={`Ask the agent about: ${askError.message.split('\n')[0]} (Ctrl+Shift+E)`}
            tabIndex={-1}
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={() => store.agentExplainError()}
          >
            <span aria-hidden="true">✗</span> Ask agent
          </button>
        )}
        {failed && <BusyStrip key={failed.key} s={failed} place={tabs ? '' : agentClosed ? ' beside-agent' : ' beside-new'} />}
        {sessions.map((s) => (
          <SessionTerminal key={s.key} id={s.id} active={s.id === activeSession} />
        ))}
      </div>
    </div>
  )
}

interface XTermInternals {
  _core?: { _renderService?: { _renderDebouncer?: { _innerRefresh?: () => void } } }
}

/**
 * Draws the rows xterm has queued now instead of at the next animation frame. Private xterm API (FitAddon
 * uses `_core._renderService` too); if it is missing, xterm simply draws at the next frame as before.
 */
function renderNow(term: XTerm): void {
  ;(term as unknown as XTermInternals)._core?._renderService?._renderDebouncer?._innerRefresh?.()
}

/** Ctrl+click on a link, as in Windows Terminal (a plain click selects): a tab of the default browser. */
function openLink(e: MouseEvent, url: string): void {
  if (e.ctrlKey && /^https?:\/\//i.test(url)) void window.pc.openUrl(url)
}

/** Longest wrapped line searched for links, in rows. */
const MAX_LINK_ROWS = 32

/** The web links of the logical (wrapped) line holding buffer row `y` (1-based), for xterm's link provider. */
function urlLinks(term: XTerm, y: number): ILink[] | undefined {
  const buf = term.buffer.active
  let first = y - 1
  while (first > 0 && buf.getLine(first)?.isWrapped && y - 1 - first < MAX_LINK_ROWS) first--
  let last = y - 1
  while (buf.getLine(last + 1)?.isWrapped && last - first < MAX_LINK_ROWS) last++
  let text = ''
  for (let row = first; row <= last; row++) text += buf.getLine(row)?.translateToString(row === last) ?? ''
  const links = findUrls(text).map(
    (m): ILink => ({ range: cellRange(m.start, m.end, first, term.cols), text: m.url, activate: openLink }),
  )
  return links.length > 0 ? links : undefined
}

/** One session's xterm. id 0: the first session, started here once the terminal knows its size. */
function SessionTerminal({ id, active }: { id: number; active: boolean }): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  /** Fits the terminal to its host; `settled` applies the size at once, else as one step of a resize. */
  const fitRef = useRef<((settled: boolean) => void) | null>(null)
  const activeRef = useRef(active)
  const idRef = useRef(id)
  // The first session's id arrives after its terminal exists.
  useEffect(() => {
    idRef.current = id
  }, [id])
  const focus = useStore((s) => s.focus)
  // A dialog, menu, jobs dropdown or list popup takes the keyboard while it is open; the focus state stays
  // 'terminal' (a key from the terminal opened it), so the terminal takes the keyboard back when it closes.
  const overlay = useStore((s) => popupOpen(s))
  const fontFamily = useStore((s) => s.config.terminalFontFamily)
  const fontSize = useStore((s) => s.config.terminalFontSize)
  const lineHeight = useStore((s) => s.config.terminalLineHeight)

  useEffect(() => {
    let disposed = false
    const cleanups: (() => void)[] = []

    void (async () => {
      const c = store.get().config
      const font = fontOptions(c.terminalFontFamily, c.terminalFontSize, c.terminalLineHeight)
      await loadFont(font)
      if (disposed || !host.current) return

      const term = new XTerm({
        ...font,
        fontWeightBold: 600,
        theme: THEME,
        cursorBlink: true,
        cursorStyle: 'bar',
        scrollback: 10000,
        allowProposedApi: true,
        windowsPty: { backend: 'conpty' },
        // OSC 8 hyperlinks: xterm's default asks with confirm() and calls window.open, a WebView window.
        linkHandler: { activate: (e, url) => openLink(e, url), allowNonHttpProtocols: false },
      })
      term.registerLinkProvider({ provideLinks: (y, done) => done(urlLinks(term, y)) })
      termRef.current = term
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.loadAddon(new Unicode11Addon())
      term.unicode.activeVersion = '11'
      term.open(host.current)
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => webgl.dispose())
        term.loadAddon(webgl)
      } catch {
        /* DOM renderer fallback */
      }
      // The WebGL addon sizes its canvas's pixels in a ResizeObserver of its own, which wipes the canvas and
      // queues the redraw for the next animation frame: the text blinks on every step of a resize. Observers
      // are called in the order they were made, so this one runs right after xterm's, in the same frame, and
      // draws the rows there.
      const canvasRo = new ResizeObserver(() => renderNow(term))
      for (const canvas of term.element?.querySelectorAll('canvas') ?? []) {
        try {
          canvasRo.observe(canvas, { box: 'device-pixel-content-box' })
        } catch {
          canvasRo.observe(canvas)
        }
      }
      cleanups.push(() => canvasRo.disconnect())
      // Resizing the canvas wipes it, and xterm redraws only at the next animation frame: a blank frame on
      // every step of a drag. So the rows are drawn at once, in the same frame. Not fit.fit(), which also
      // clears the canvas first.
      let colsTimer = 0
      const fitNow = (settled: boolean): void => {
        window.clearTimeout(colsTimer)
        const want = fit.proposeDimensions()
        if (!want || Number.isNaN(want.cols) || Number.isNaN(want.rows)) return
        const cur = { cols: term.cols, rows: term.rows }
        const plan = settled ? { now: want } : planResize(cur, want, term.buffer.active.length)
        if (plan.now.cols !== cur.cols || plan.now.rows !== cur.rows) {
          term.resize(plan.now.cols, plan.now.rows)
          renderNow(term)
        }
        if (plan.later) colsTimer = window.setTimeout(() => fitNow(true), COLS_DEBOUNCE_MS)
      }
      fitRef.current = fitNow
      cleanups.push(() => window.clearTimeout(colsTimer))
      fitNow(true)

      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== 'keydown') return true
        const c = chord(ev)
        // App keys, session/agent keys and keys.ps1's -InTerminal keys win over PSReadLine.
        const action = terminalKeyAction(c, store.keymap, store.terminalKeys)
        if (action) {
          ev.preventDefault()
          // Ctrl+Shift+C over a terminal selection copies that, as in Windows Terminal; else the panel's paths.
          if (action === 'copyPaths' && term.hasSelection()) {
            void navigator.clipboard.writeText(term.getSelection())
            term.clearSelection()
            return false
          }
          store.dispatch(action)
          return false
        }
        // Windows Terminal behaviour: Ctrl+C copies when there is a selection.
        if (c === 'Ctrl+C' && term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection())
          term.clearSelection()
          return false
        }
        if (c === 'Ctrl+V') {
          ev.preventDefault()
          void navigator.clipboard.readText().then((t) => t && term.paste(t))
          return false
        }
        return true
      })

      term.buffer.onBufferChange((b) => {
        if (idRef.current) store.updateSession(idRef.current, { fullScreen: b.type === 'alternate' })
      })
      term.onData((d) => {
        if (idRef.current) window.pc.ptyWrite(idRef.current, d)
      })
      term.onResize(({ cols, rows }) => {
        store.noteTerminalSize(cols, rows)
        if (idRef.current) window.pc.ptyResize(idRef.current, cols, rows)
      })
      // Not behind an open popup: the focus goes back there (lib/focusTrap.ts).
      term.textarea?.addEventListener('focus', () => {
        if (!popupOpen(store.get())) store.setFocus('terminal')
      })

      // Windows console behaviour: a right click copies the selection (and clears it), else pastes.
      const el = host.current
      const onContextMenu = (ev: MouseEvent): void => {
        ev.preventDefault()
        if (term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection())
          term.clearSelection()
        } else {
          void navigator.clipboard.readText().then((t) => t && term.paste(t))
        }
        term.focus()
      }
      el.addEventListener('contextmenu', onContextMenu)
      cleanups.push(() => el.removeEventListener('contextmenu', onContextMenu))

      // Files dropped on the terminal (Explorer, our panels): their paths at the cursor, as Windows Terminal
      // does. term.paste brackets them when PSReadLine asked for it, so nothing runs; the user goes on typing.
      // Copy or link, whichever the source allows; never move, which would tell the source to delete its item.
      // The drag comes from the app's drop target (store/drops.ts), which hands the active session's
      // terminal the paths; the highlight (is-drop-target) follows state.dropHover.
      const insertPaths = (paths: string[]): void => {
        if (paths.length === 0) return
        store.setFocus('terminal')
        term.focus()
        const b = term.buffer.active
        const x = b.cursorX
        const before = x === 0 ? '' : (b.getLine(b.baseY + b.cursorY)?.getCell(x - 1)?.getChars() || ' ')
        term.paste(dropText(paths, before))
      }
      const offDrop = store.subscribe(() => {
        const s = store.get()
        el.classList.toggle('is-drop-target', activeRef.current && s.dropHover?.target === 'terminal')
        if (activeRef.current) store.terminalDrop = insertPaths
      })
      if (activeRef.current) store.terminalDrop = insertPaths
      cleanups.push(() => {
        offDrop()
        if (store.terminalDrop === insertPaths) store.terminalDrop = null
      })

      // Fitted in the observer's callback, after layout and before paint, so the new size shows in the same
      // frame as the new layout (a requestAnimationFrame would show the old size for a frame first).
      // A hidden tab fits when it is shown again.
      const ro = new ResizeObserver(() => {
        if (activeRef.current) fitNow(false)
      })
      ro.observe(host.current)
      cleanups.push(() => ro.disconnect())

      const sid = idRef.current || (await store.startSession(term.cols, term.rows))
      if (disposed) return
      idRef.current = sid
      // The session may have been started at another size (a new tab is created before its terminal).
      window.pc.ptyResize(sid, term.cols, term.rows)
      // The agent's read_terminal and a card's output: the buffer as text lines, wrapped rows joined into one line.
      const linesFrom = (start: number): string[] => {
        const b = term.buffer.active
        const lines: string[] = []
        for (let i = Math.max(0, start); i < b.length; i++) {
          const row = b.getLine(i)
          if (!row) continue
          const text = row.translateToString(true)
          if (row.isWrapped && lines.length) lines[lines.length - 1] += text
          else lines.push(text)
        }
        return lines
      }
      const read = {
        lines: () => linesFrom(0),
        mark: () => {
          const m = term.registerMarker(0)
          return (): string[] | null => {
            const at = m && !m.isDisposed ? m.line : -1
            m?.dispose()
            return at < 0 ? null : linesFrom(at)
          }
        },
      }
      cleanups.push(store.attachTerminal(sid, (d) => term.write(d), { cols: term.cols, rows: term.rows }, read))
      if (store.get().activeSession === sid && store.get().focus === 'terminal') term.focus()
    })()

    return () => {
      disposed = true
      cleanups.forEach((f) => f())
      termRef.current?.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // Created once: the pwsh session must never restart on re-render. Font changes apply below.
  }, [])

  // Live font changes (settings preview): update options, then re-fit so pwsh gets the new size.
  useEffect(() => {
    let cancelled = false
    const font = fontOptions(fontFamily, fontSize, lineHeight)
    void loadFont(font).then(() => {
      const t = termRef.current
      if (cancelled || !t) return
      if (t.options.fontFamily === font.fontFamily && t.options.fontSize === font.fontSize && t.options.lineHeight === font.lineHeight) return
      t.options.fontFamily = font.fontFamily
      t.options.fontSize = font.fontSize
      t.options.lineHeight = font.lineHeight
      t.options.fontWeight = font.fontWeight
      fitRef.current?.(true)
    })
    return () => {
      cancelled = true
    }
  }, [fontFamily, fontSize, lineHeight])

  // Shown again: it kept its size while hidden, but the window may have changed meanwhile.
  useEffect(() => {
    activeRef.current = active
    if (active) fitRef.current?.(true)
  }, [active])

  useEffect(() => {
    const t = termRef.current
    if (!t) return
    if (active && focus === 'terminal' && !overlay) t.focus()
    else if (!overlay) t.blur()
  }, [focus, active, overlay])

  return <div ref={host} className={`terminal-xterm${active ? '' : ' is-hidden'}`} />
}
