// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// PSReadLine colours (ANSI escape sequences) as CSS, for highlighting code in the terminal's colours.
// The 16 base colours become `var(--ansi-N)`, set from the terminal theme (App.tsx), so the F3 viewer can use
// darker ones on a light theme; 256-colour and true-colour sequences become their RGB value.
import type { FileStyle, PsColorToken, PsColors } from '@shared/protocol'

/** xterm theme keys in ANSI order 0–15. */
export const ANSI_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const

/** `--ansi-0` … `--ansi-15` from a terminal theme. */
export function ansiVars(theme: Partial<Record<(typeof ANSI_KEYS)[number], string>>): Record<string, string> {
  const out: Record<string, string> = {}
  ANSI_KEYS.forEach((k, i) => {
    if (theme[k]) out[`--ansi-${i}`] = theme[k]
  })
  return out
}

const hex = (n: number): string => n.toString(16).padStart(2, '0')

/** xterm's 256-colour palette entry 16–255 as #rrggbb. */
function color256(n: number): string {
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return `#${hex(v)}${hex(v)}${hex(v)}`
  }
  const i = n - 16
  const level = (c: number): number => (c === 0 ? 0 : 55 + c * 40)
  return `#${hex(level(Math.floor(i / 36)))}${hex(level(Math.floor(i / 6) % 6))}${hex(level(i % 6))}`
}

/**
 * The foreground colour an SGR sequence sets (`\x1b[93m`, `\x1b[38;5;214m`, `\x1b[1;38;2;255;0;0m`), as CSS,
 * or null when it sets none (or resets it). The last foreground in the sequence wins.
 */
export function sgrColor(seq: string): string | null {
  let color: string | null = null
  // eslint-disable-next-line no-control-regex -- an escape sequence starts with ESC
  for (const m of seq.matchAll(/\x1b\[([\d;:]*)m/g)) {
    const p = m[1].split(/[;:]/).map((x) => (x === '' ? 0 : Number(x)))
    for (let i = 0; i < p.length; i++) {
      const c = p[i]
      if (c === 0 || c === 39) color = null
      else if (c >= 30 && c <= 37) color = `var(--ansi-${c - 30})`
      else if (c >= 90 && c <= 97) color = `var(--ansi-${c - 90 + 8})`
      else if (c === 38 && p[i + 1] === 5 && p[i + 2] !== undefined) {
        const n = p[i + 2]
        if (n >= 0 && n <= 255) color = n < 16 ? `var(--ansi-${n})` : color256(n)
        i += 2
      } else if (c === 38 && p[i + 1] === 2 && p.length >= i + 5) {
        const [r, g, b] = p.slice(i + 2, i + 5).map((v) => Math.min(255, Math.max(0, v)))
        color = `#${hex(r)}${hex(g)}${hex(b)}`
        i += 4
      } else if (c === 48 && (p[i + 1] === 5 || p[i + 1] === 2)) i += p[i + 1] === 5 ? 2 : 4 // a background: skipped
    }
  }
  return color
}

/** A piece of text and the SGR style in effect for it (none = the cell's own colour). */
export interface SgrRun {
  text: string
  st?: FileStyle
}

/** What SGR sequences have set so far; colours are `ansi:N` or `#rrggbb`. */
interface SgrState {
  fg?: string
  bg?: string
  bold?: true
  dim?: true
  italic?: true
  underline?: true
  inverse?: true
  strike?: true
}

/** The extended colour at p[i] (`38` or `48`, then `5;n` or `2;r;g;b`), and how many parameters follow it. */
function extendedColor(p: readonly number[], i: number): { color?: string; used: number } {
  if (p[i + 1] === 5) {
    const n = p[i + 2]
    return n >= 0 && n <= 255 ? { color: n < 16 ? `ansi:${n}` : color256(n), used: 2 } : { used: 2 }
  }
  if (p[i + 1] !== 2) return { used: 0 }
  if (p.length < i + 5) return { used: 4 }
  const [r, g, b] = p.slice(i + 2, i + 5).map((v) => Math.min(255, Math.max(0, v)))
  return { color: `#${hex(r)}${hex(g)}${hex(b)}`, used: 4 }
}

/** The state after one SGR sequence with these parameters (`1;38;5;208`). */
function applySgr(state: SgrState, params: string): SgrState {
  // `4:3` is an underline style (4:0 none), not "underline, italic".
  const p = params.replace(/(^|;)4:(\d+)/g, (_, sep: string, style: string) => `${sep}${Number(style) === 0 ? 24 : 4}`).split(/[;:]/).map(Number)
  let next: SgrState = { ...state }
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === 0) next = {}
    else if (c === 1) next.bold = true
    else if (c === 2) next.dim = true
    else if (c === 3) next.italic = true
    else if (c === 4 || c === 21) next.underline = true
    else if (c === 7) next.inverse = true
    else if (c === 9) next.strike = true
    else if (c === 22) {
      delete next.bold
      delete next.dim
    } else if (c === 23) delete next.italic
    else if (c === 24) delete next.underline
    else if (c === 27) delete next.inverse
    else if (c === 29) delete next.strike
    else if (c === 39) delete next.fg
    else if (c === 49) delete next.bg
    else if (c >= 30 && c <= 37) next.fg = `ansi:${c - 30}`
    else if (c >= 40 && c <= 47) next.bg = `ansi:${c - 40}`
    else if (c >= 90 && c <= 97) next.fg = `ansi:${c - 90 + 8}`
    else if (c >= 100 && c <= 107) next.bg = `ansi:${c - 100 + 8}`
    else if (c === 38 || c === 48) {
      const { color, used } = extendedColor(p, i)
      if (color) next[c === 38 ? 'fg' : 'bg'] = color
      i += used
    }
  }
  return next
}

/** Text split at its SGR sequences into runs, `style` giving a run's style (undefined: none); equal neighbours are one run. */
function splitSgr<T extends object>(text: string, style: (s: SgrState) => T): { text: string; st?: T }[] {
  const runs: { text: string; st?: T }[] = []
  let state: SgrState = {}
  let at = 0
  const push = (to: number): void => {
    if (to <= at) return
    const piece = text.slice(at, to)
    const made = style(state)
    const st = Object.keys(made).length > 0 ? made : undefined
    const last = runs[runs.length - 1]
    if (last && JSON.stringify(last.st) === JSON.stringify(st)) last.text += piece
    else runs.push(st ? { text: piece, st } : { text: piece })
  }
  // eslint-disable-next-line no-control-regex -- an escape sequence starts with ESC
  for (const m of text.matchAll(/\x1b\[([\d;:]*)m/g)) {
    push(m.index)
    at = m.index + m[0].length
    state = applySgr(state, m[1])
  }
  push(text.length)
  return runs
}

/**
 * Text with SGR sequences ($PSStyle in the PowerShell format view, #197) as runs of text with their style:
 * 1 bold, 2 dim, 3 italic, 9 strike (22/23/29 off), 30–37 90–97 38;5;n 38;2;r;g;b 39 the colour, 0 all off.
 * Colours are FileStyle values (`ansi:N`, `#rrggbb`); backgrounds, underline and inverse are dropped.
 */
export function sgrRuns(text: string): SgrRun[] {
  return splitSgr<FileStyle>(text, (s) => ({
    ...(s.fg ? { c: s.fg } : {}),
    ...(s.bold ? { b: true } : {}),
    ...(s.dim ? { d: true } : {}),
    ...(s.italic ? { i: true } : {}),
    ...(s.strike ? { s: true } : {}),
  }))
}

/** Whether a fence's language is terminal output with its escape sequences (#191). */
export const isAnsiFence = (lang: string): boolean => /^(?:console-)?ansi$/i.test(lang)

/**
 * Escape sequences that are not SGR: OSC, DCS and the like up to their terminator (or the line's end when it is
 * missing), other CSI sequences (cursor moves, erasing), two- and three-character ones.
 */
const OTHER_ESCAPES =
  // eslint-disable-next-line no-control-regex -- escape sequences are control characters
  /\x1b[\]PX^_][^\x07\x1b\r\n]*(?:\x07|\x1b\\)?|\x1b\[(?![\d;:]*m)[0-?]*[ -/]*[@-~]?|\x1b[ -/]+[0-~]?|\x1b(?!\[)[0-~]?/g

/** `text` without any escape sequence: what the copy button of an ansi block copies. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex -- an escape sequence starts with ESC
  return text.replace(OTHER_ESCAPES, '').replace(/\x1b\[[\d;:]*m/g, '')
}

/** The inline style of a span of terminal output, as React takes it. */
export interface AnsiStyle {
  color?: string
  backgroundColor?: string
  fontWeight?: number
  fontStyle?: string
  opacity?: number
  textDecoration?: string
}

const cssColor = (c: string): string => (c.startsWith('ansi:') ? `var(--ansi-${c.slice(5)})` : c)

/**
 * Terminal output (an ```ansi fence, #191) as pieces of text with their CSS: 16, 256 and true colours for text and
 * background, bold, dim, italic, underline, strike, inverse. Inverse without a colour of its own takes the block's
 * (`--ansi-fg`, `--ansi-bg`). Other escape sequences are dropped.
 */
export function ansiToSpans(text: string): { text: string; st?: AnsiStyle }[] {
  return splitSgr<AnsiStyle>(text.replace(OTHER_ESCAPES, ''), (s) => {
    const fg = s.fg && cssColor(s.fg)
    const bg = s.bg && cssColor(s.bg)
    const color = s.inverse ? (bg ?? 'var(--ansi-bg)') : fg
    const back = s.inverse ? (fg ?? 'var(--ansi-fg)') : bg
    const line = [s.underline && 'underline', s.strike && 'line-through'].filter(Boolean).join(' ')
    return {
      ...(color ? { color } : {}),
      ...(back ? { backgroundColor: back } : {}),
      ...(s.bold ? { fontWeight: 700 } : {}),
      ...(s.italic ? { fontStyle: 'italic' } : {}),
      ...(s.dim ? { opacity: 0.65 } : {}),
      ...(line ? { textDecoration: line } : {}),
    }
  })
}

/** highlight.js colour slots (app.css `--syn-*`) and the PSReadLine token each takes its colour from. */
export const SYNTAX_FROM_PS: Record<string, PsColorToken> = {
  '--syn-builtin': 'command',
  '--syn-name': 'command',
  '--syn-keyword': 'keyword',
  '--syn-string': 'string',
  '--syn-number': 'number',
  '--syn-comment': 'comment',
  '--syn-type': 'type',
  '--syn-variable': 'variable',
  '--syn-parameter': 'parameter',
  '--syn-operator': 'operator',
  '--syn-member': 'member',
  '--syn-meta': 'member',
}

/**
 * CSS for the 'powershell' syntax theme from the session's PSReadLine colours: declared on the viewer, rendered Markdown and the
 * agent pane themselves, so `var(--ansi-N)` resolves there (the viewer's light-theme ANSI colours apply).
 * Tokens without a usable colour keep app.css's defaults (PSReadLine's own).
 */
export function psSyntaxCss(colors: PsColors): string {
  const decls = Object.entries(SYNTAX_FROM_PS)
    .map(([slot, token]) => {
      const seq = colors[token]
      const css = typeof seq === 'string' ? sgrColor(seq) : null
      return css ? `${slot}: ${css};` : ''
    })
    .filter(Boolean)
  return decls.length ? `:root[data-syntax='powershell'] :is(.viewer-text.hljs, .agent-pane, .viewer-md) { ${decls.join(' ')} }` : ''
}
