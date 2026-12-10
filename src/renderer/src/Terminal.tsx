import { useEffect, useRef } from 'react'
import { Terminal as XTerm, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { store } from './store'
import { useStore } from './useStore'
import { chord, TERMINAL_KEYS } from './lib/keys'
import { fontStack } from './lib/layout'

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

// Installed Nerd Font variants supply prompt glyphs (oh-my-posh, starship) after the chosen font.
const FALLBACK =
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

export function Terminal(): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const focus = useStore((s) => s.focus)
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
      })
      termRef.current = term
      const fit = new FitAddon()
      fitRef.current = fit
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
      fitRef.current?.fit()
    })
    return () => {
      cancelled = true
    }
  }, [fontFamily, fontSize, lineHeight])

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
