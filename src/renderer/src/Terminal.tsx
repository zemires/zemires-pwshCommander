import { useEffect, useRef } from 'react'
import { Terminal as XTerm, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { store } from './store'
import { useStore } from './useStore'
import { chord, TERMINAL_KEYS } from './lib/keys'

// zemires palette for ANSI: warm near-black canvas, cyan stays the brightest accent.
const THEME: ITheme = {
  background: '#141210',
  foreground: '#c9c7c4',
  cursor: '#00b6f1',
  cursorAccent: '#141210',
  selectionBackground: 'rgba(0, 182, 241, 0.30)',
  black: '#28211f',
  red: '#f07468',
  green: '#5cbf8a',
  yellow: '#e0a548',
  blue: '#7aa2ff',
  magenta: '#b597ff',
  cyan: '#00b6f1',
  white: '#c9c7c4',
  brightBlack: '#89817b',
  brightRed: '#ff7a7a',
  brightGreen: '#6cc77e',
  brightYellow: '#ffd93d',
  brightBlue: '#9bb8ff',
  brightMagenta: '#ff4e9b',
  brightCyan: '#33c6f4',
  brightWhite: '#f1f2f2',
}

// Design-system font first; installed Nerd Font variants supply prompt glyphs (oh-my-posh, starship).
const FONT =
  '"Caskaydia Cove", "CaskaydiaCove Nerd Font", "CaskaydiaCove NF", "CaskaydiaMono Nerd Font", "Cascadia Code NF", "Cascadia Code", Consolas, monospace'

export function Terminal(): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const focus = useStore((s) => s.focus)
  const fontSize = useStore((s) => s.config.fontSize)

  useEffect(() => {
    let disposed = false
    const cleanups: (() => void)[] = []

    void (async () => {
      await document.fonts.load(`${fontSize}px "Caskaydia Cove"`).catch(() => undefined)
      if (disposed || !host.current) return

      const term = new XTerm({
        fontFamily: FONT,
        fontSize,
        fontWeight: 300,
        fontWeightBold: 600,
        lineHeight: 1.15,
        theme: THEME,
        cursorBlink: true,
        cursorStyle: 'bar',
        scrollback: 10000,
        allowProposedApi: true,
        windowsPty: { backend: 'conpty' },
      })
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
      fit.fit()

      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== 'keydown') return true
        const c = chord(ev)
        const action = TERMINAL_KEYS[c] ?? (store.keymap.get(c) === 'toggleTerminal' ? 'toggleTerminal' : undefined)
        if (action) {
          ev.preventDefault()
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

      term.onData((d) => window.pc.ptyWrite(d))
      term.onResize(({ cols, rows }) => window.pc.ptyResize(cols, rows))
      cleanups.push(window.pc.onPtyData((d) => term.write(d)))
      term.textarea?.addEventListener('focus', () => store.setFocus('terminal'))

      let raf = 0
      const ro = new ResizeObserver(() => {
        cancelAnimationFrame(raf)
        raf = requestAnimationFrame(() => fit.fit())
      })
      ro.observe(host.current)
      cleanups.push(() => ro.disconnect())

      await store.startSession(term.cols, term.rows)
    })()

    return () => {
      disposed = true
      cleanups.forEach((f) => f())
      termRef.current?.dispose()
      termRef.current = null
    }
    // Font size changes need a restart of the app; the session must not restart on re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const t = termRef.current
    if (!t) return
    if (focus === 'terminal') t.focus()
    else t.blur()
  }, [focus])

  return (
    <div
      className={`terminal-host${focus === 'terminal' ? ' is-focused' : ''}`}
      onMouseDown={() => store.setFocus('terminal')}
    >
      <div ref={host} className="terminal-xterm" />
    </div>
  )
}
