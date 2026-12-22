// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../AgentMarkdown'
import { diagramError, isDarkScheme, isMermaidFence, linkHref, MAX_DIAGRAM_CHARS, tooLargeText } from './mermaid'

const render = (text: string, diagrams: boolean): string => renderToStaticMarkup(createElement(Markdown, { text, diagrams }))
const FENCE = '```mermaid\nflowchart LR\n  A --> B\n```'

describe('isMermaidFence', () => {
  it('takes mermaid in any case', () => {
    for (const l of ['mermaid', 'Mermaid', 'MERMAID']) expect(isMermaidFence(l), l).toBe(true)
  })
  it('leaves other languages', () => {
    for (const l of ['', 'powershell', 'mermaidjs', 'text', null, undefined]) expect(isMermaidFence(l), String(l)).toBe(false)
  })
})

describe('isDarkScheme', () => {
  it('reads the root color-scheme', () => {
    expect(isDarkScheme('dark')).toBe(true)
    expect(isDarkScheme('normal')).toBe(true)
    expect(isDarkScheme('light')).toBe(false)
    expect(isDarkScheme('light dark')).toBe(false)
  })
})

describe('diagramError', () => {
  it('keeps the message with its caret lines', () => {
    const e = new Error('Error at line 2, column 9: Expected a node id.\n2 |   A --> \n  |         ^\n')
    expect(diagramError(e)).toBe('Error at line 2, column 9: Expected a node id.\n2 |   A --> \n  |         ^')
  })
  it('takes strings and anything else', () => {
    expect(diagramError('bad')).toBe('bad')
    expect(diagramError(undefined)).toBe('The diagram could not be drawn.')
    expect(diagramError(Object.assign(new Error(''), { name: 'MermaidError' }))).toBe('MermaidError')
  })
})

describe('tooLargeText', () => {
  it('names both sizes', () => {
    expect(tooLargeText(MAX_DIAGRAM_CHARS + 1)).toBe('This diagram has 50,001 characters, more than the 50,000 drawn here.')
  })
})

describe('linkHref', () => {
  const el = (attrs: Record<string, string>): Element =>
    ({ getAttribute: (n: string) => attrs[n] ?? null, getAttributeNS: (_: string, n: string) => attrs[`ns:${n}`] ?? null }) as unknown as Element
  it('reads href, then xlink:href', () => {
    expect(linkHref(null)).toBe(null)
    expect(linkHref(el({ href: 'https://a' }))).toBe('https://a')
    expect(linkHref(el({ 'ns:href': 'https://b' }))).toBe('https://b')
    expect(linkHref(el({}))).toBe(null)
  })
})

describe('Markdown with diagrams', () => {
  it('shows a mermaid fence as its source until the diagram renders', () => {
    const html = render(FENCE, true)
    expect(html).toContain('class="mermaid-source"')
    expect(html).toContain('flowchart LR')
  })
  it('keeps mermaid fences as code without diagrams (the agent pane)', () => {
    const html = render(FENCE, false)
    expect(html).not.toContain('mermaid-source')
    expect(html).toContain('class="agent-code"')
  })
  it('leaves other fences as code blocks', () => {
    const html = render('```powershell\nGet-Item x\n```', true)
    expect(html).not.toContain('mermaid')
    expect(html).toContain('class="agent-code"')
  })
  it('notes a diagram over the limit without rendering it', () => {
    const big = '```mermaid\nflowchart LR\n' + '  A --> B\n'.repeat(MAX_DIAGRAM_CHARS / 9) + '```'
    const html = render(big, true)
    expect(html).toContain('mermaid-source is-error')
    expect(html).toContain('more than the 50,000 drawn here')
  })
})
