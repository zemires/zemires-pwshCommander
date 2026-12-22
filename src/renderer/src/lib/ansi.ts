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

/**
 * Text with SGR sequences ($PSStyle in the PowerShell format view, #197) as runs of text with their style:
 * 1 bold, 2 dim, 3 italic, 9 strike (22/23/29 off), 30–37 90–97 38;5;n 38;2;r;g;b 39 the colour, 0 all off.
 * Colours are FileStyle values (`ansi:N`, `#rrggbb`); backgrounds and other sequences are dropped.
 */
export function sgrRuns(text: string): SgrRun[] {
  const runs: SgrRun[] = []
  let st: FileStyle = {}
  let at = 0
  const push = (to: number): void => {
    if (to <= at) return
    const piece = text.slice(at, to)
    const style = Object.keys(st).length > 0 ? { ...st } : undefined
    const last = runs[runs.length - 1]
    if (last && JSON.stringify(last.st) === JSON.stringify(style)) last.text += piece
    else runs.push(style ? { text: piece, st: style } : { text: piece })
  }
  // eslint-disable-next-line no-control-regex -- an escape sequence starts with ESC
  for (const m of text.matchAll(/\x1b\[([\d;:]*)m/g)) {
    push(m.index)
    at = m.index + m[0].length
    const p = m[1] === '' ? [0] : m[1].split(/[;:]/).map((x) => (x === '' ? 0 : Number(x)))
    const next: FileStyle = { ...st }
    for (let i = 0; i < p.length; i++) {
      const c = p[i]
      if (c === 0) {
        for (const k of Object.keys(next)) delete next[k as keyof FileStyle]
      } else if (c === 1) next.b = true
      else if (c === 2) next.d = true
      else if (c === 3) next.i = true
      else if (c === 9) next.s = true
      else if (c === 22) {
        delete next.b
        delete next.d
      } else if (c === 23) delete next.i
      else if (c === 29) delete next.s
      else if (c === 39) delete next.c
      else if (c >= 30 && c <= 37) next.c = `ansi:${c - 30}`
      else if (c >= 90 && c <= 97) next.c = `ansi:${c - 90 + 8}`
      else if (c === 38 && p[i + 1] === 5 && p[i + 2] !== undefined) {
        const n = p[i + 2]
        if (n >= 0 && n <= 255) next.c = n < 16 ? `ansi:${n}` : color256(n)
        i += 2
      } else if (c === 38 && p[i + 1] === 2 && p.length >= i + 5) {
        const [r, g, b] = p.slice(i + 2, i + 5).map((v) => Math.min(255, Math.max(0, v)))
        next.c = `#${hex(r)}${hex(g)}${hex(b)}`
        i += 4
      } else if (c === 48 && (p[i + 1] === 5 || p[i + 1] === 2)) i += p[i + 1] === 5 ? 2 : 4 // a background: skipped
    }
    st = next
  }
  push(text.length)
  return runs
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
 * CSS for the 'powershell' syntax theme from the session's PSReadLine colours: declared on the viewer and the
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
  return decls.length ? `:root[data-syntax='powershell'] :is(.viewer-text.hljs, .agent-pane) { ${decls.join(' ')} }` : ''
}
