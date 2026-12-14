import { describe, expect, it } from 'vitest'
import { ansiVars, psSyntaxCss, sgrColor } from './ansi'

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
      ":root[data-syntax='powershell'] :is(.viewer-text.hljs, .agent-pane) { --syn-builtin: var(--ansi-11); --syn-name: var(--ansi-11); --syn-string: #010203; }",
    )
  })
  it('gives nothing when no colour is usable', () => {
    expect(psSyntaxCss({})).toBe('')
    expect(psSyntaxCss({ command: '}; body { display: none' })).toBe('')
  })
})

describe('ansiVars', () => {
  it('names the theme colours in ANSI order', () => {
    expect(ansiVars({ black: '#000', brightYellow: '#ff0', brightWhite: '#fff' })).toEqual({ '--ansi-0': '#000', '--ansi-11': '#ff0', '--ansi-15': '#fff' })
  })
})
