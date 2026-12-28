// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { ansiToSpans, ansiVars, isAnsiFence, psSyntaxCss, sgrColor, sgrRuns, stripAnsi } from './ansi'

const E = '\x1b'

describe('sgrColor', () => {
  it('maps the 16 base colours to the terminal palette', () => {
    expect(sgrColor(`${E}[93m`)).toBe('var(--ansi-11)')
    expect(sgrColor(`${E}[36m`)).toBe('var(--ansi-6)')
    expect(sgrColor(`${E}[90m`)).toBe('var(--ansi-8)')
    expect(sgrColor(`${E}[1;32m`)).toBe('var(--ansi-2)')
    expect(sgrColor(`${E}[32;1;3m`)).toBe('var(--ansi-2)')
  })
  it('maps 256 colours and true colour to RGB', () => {
    expect(sgrColor(`${E}[38;5;9m`)).toBe('var(--ansi-9)')
    expect(sgrColor(`${E}[38;5;214m`)).toBe('#ffaf00')
    expect(sgrColor(`${E}[38;5;16m`)).toBe('#000000')
    expect(sgrColor(`${E}[38;5;232m`)).toBe('#080808')
    expect(sgrColor(`${E}[38;5;255m`)).toBe('#eeeeee')
    expect(sgrColor(`${E}[38;2;255;128;0m`)).toBe('#ff8000')
    expect(sgrColor(`${E}[1;38;2;300;0;0m`)).toBe('#ff0000')
  })
  it('skips backgrounds and gives null without a foreground', () => {
    expect(sgrColor(`${E}[30;47m`)).toBe('var(--ansi-0)')
    expect(sgrColor(`${E}[48;5;238m`)).toBeNull()
    expect(sgrColor(`${E}[48;2;1;2;3;93m`)).toBe('var(--ansi-11)')
    expect(sgrColor(`${E}[1m`)).toBeNull()
    expect(sgrColor(`${E}[93m${E}[0m`)).toBeNull()
    expect(sgrColor(`${E}[39m`)).toBeNull()
    expect(sgrColor('red')).toBeNull()
    expect(sgrColor('')).toBeNull()
  })
})

describe('psSyntaxCss', () => {
  it('builds the powershell theme rule from the session colours', () => {
    const css = psSyntaxCss({ command: `${E}[93m`, string: `${E}[38;2;1;2;3m`, parameter: `${E}[1m` })
    expect(css).toBe(
      ":root[data-syntax='powershell'] :is(.viewer-text.hljs, .agent-pane, .viewer-md) { --syn-builtin: var(--ansi-11); --syn-name: var(--ansi-11); --syn-string: #010203; }",
    )
  })
  it('gives nothing when no colour is usable', () => {
    expect(psSyntaxCss({})).toBe('')
    expect(psSyntaxCss({ command: '}; body { display: none' })).toBe('')
  })
})

describe('sgrRuns', () => {
  it('splits text into styled runs', () => {
    expect(sgrRuns('plain')).toEqual([{ text: 'plain' }])
    expect(sgrRuns(`${E}[44;1msrc${E}[0m`)).toEqual([{ text: 'src', st: { b: true } }])
    expect(sgrRuns(`a ${E}[32;3mb${E}[23mc${E}[39m d`)).toEqual([
      { text: 'a ' },
      { text: 'b', st: { c: 'ansi:2', i: true } },
      { text: 'c', st: { c: 'ansi:2' } },
      { text: ' d' },
    ])
    expect(sgrRuns(`${E}[38;5;208mx${E}[38;2;1;2;3my${E}[95;2;9mz`)).toEqual([
      { text: 'x', st: { c: '#ff8700' } },
      { text: 'y', st: { c: '#010203' } },
      { text: 'z', st: { c: 'ansi:13', d: true, s: true } },
    ])
    // A sequence that changes nothing does not split the run.
    expect(sgrRuns(`${E}[1mab${E}[1mcd${E}[m`)).toEqual([{ text: 'abcd', st: { b: true } }])
  })
})

describe('ansiToSpans', () => {
  it('gives 16, 256 and true colours for text and background', () => {
    expect(ansiToSpans(`a${E}[31mb${E}[0m${E}[97;44mc${E}[m${E}[38;5;214;48;5;9md${E}[39;49me${E}[48;2;1;2;3mf`)).toEqual([
      { text: 'a' },
      { text: 'b', st: { color: 'var(--ansi-1)' } },
      { text: 'c', st: { color: 'var(--ansi-15)', backgroundColor: 'var(--ansi-4)' } },
      { text: 'd', st: { color: '#ffaf00', backgroundColor: 'var(--ansi-9)' } },
      { text: 'e' },
      { text: 'f', st: { backgroundColor: '#010203' } },
    ])
  })
  it('gives bold, dim, italic, underline and strike, and turns each off', () => {
    expect(ansiToSpans(`${E}[1ma${E}[22;2mb${E}[22;3mc${E}[23;4md${E}[9me${E}[24;29mf`)).toEqual([
      { text: 'a', st: { fontWeight: 700 } },
      { text: 'b', st: { opacity: 0.65 } },
      { text: 'c', st: { fontStyle: 'italic' } },
      { text: 'd', st: { textDecoration: 'underline' } },
      { text: 'e', st: { textDecoration: 'underline line-through' } },
      { text: 'f' },
    ])
    expect(ansiToSpans(`${E}[4:3ma${E}[4:0mb`)).toEqual([{ text: 'a', st: { textDecoration: 'underline' } }, { text: 'b' }])
  })
  it('swaps the colours for inverse', () => {
    expect(ansiToSpans(`${E}[7ma${E}[32mb${E}[45mc${E}[27md`)).toEqual([
      { text: 'a', st: { color: 'var(--ansi-bg)', backgroundColor: 'var(--ansi-fg)' } },
      { text: 'b', st: { color: 'var(--ansi-bg)', backgroundColor: 'var(--ansi-2)' } },
      { text: 'c', st: { color: 'var(--ansi-5)', backgroundColor: 'var(--ansi-2)' } },
      { text: 'd', st: { color: 'var(--ansi-2)', backgroundColor: 'var(--ansi-5)' } },
    ])
  })
  it('drops other escape sequences', () => {
    const text = `${E}]0;title\x07${E}[2J${E}[1;1Ha${E}[?25l${E}[Kb${E}]8;;https://x.ch${E}\\link${E}]8;;${E}\\${E}(B${E}7c${E}[32md${E}`
    expect(ansiToSpans(text)).toEqual([{ text: 'ablinkc' }, { text: 'd', st: { color: 'var(--ansi-2)' } }])
    expect(stripAnsi(text)).toBe('ablinkcd')
    // An OSC without its end takes no more than its line.
    expect(stripAnsi(`${E}]0;title\nnext`)).toBe('\nnext')
  })
  it('leaves plain text as it is', () => {
    expect(ansiToSpans('[31m plain')).toEqual([{ text: '[31m plain' }])
    expect(ansiToSpans('')).toEqual([])
  })
  it('knows its fences', () => {
    expect(['ansi', 'ANSI', 'console-ansi', 'console', ''].map(isAnsiFence)).toEqual([true, true, true, false, false])
  })
})

describe('ansiVars', () => {
  it('names the theme colours in ANSI order', () => {
    expect(ansiVars({ black: '#000', brightYellow: '#ff0', brightWhite: '#fff' })).toEqual({ '--ansi-0': '#000', '--ansi-11': '#ff0', '--ansi-15': '#fff' })
  })
})
