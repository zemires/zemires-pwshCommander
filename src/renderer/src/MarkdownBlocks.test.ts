// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from './AgentMarkdown'
import { MarkdownDoc } from './DocView'
import { DiffText } from './MarkdownBlocks'

const render = (text: string, diagrams = false): string => renderToStaticMarkup(createElement(Markdown, { text, diagrams }))
const doc = (text: string): string => renderToStaticMarkup(createElement(MarkdownDoc, { text, path: '', provider: '', version: 1 }))
const fence = (lang: string, text: string): string => `\`\`\`${lang}\n${text}\n\`\`\``
/** The text of the markup, as the DOM would give it. */
const textOf = (html: string): string => [...html.matchAll(/(?:^|>)([^<]*)/g)].map((m) => m[1]).join('').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

describe('Markdown blocks', () => {
  it('draws alerts as callouts, in replies and documents', () => {
    for (const diagrams of [false, true]) {
      const html = render('> [!warning]\n> Mind **this**.\n>\n> - and this', diagrams)
      expect(html).toContain('<blockquote class="md-alert md-alert-warning">')
      expect(textOf(html)).toMatch(/^Warning\s*Mind this\.\s*and this\s*$/)
    }
    expect(render('> [!NOTE]  \n> x')).toContain('md-alert-note')
    expect(render('> [!HINT]\n> x')).toBe('<blockquote>\n<p>[!HINT]\nx</p>\n</blockquote>')
  })

  it('colours ansi fences without HTML from the text', () => {
    const html = render(fence('ansi', '\u001b[31m<b>red</b>\u001b[0m plain\u001b[2J'))
    expect(html).toContain('<span style="color:var(--ansi-1)">&lt;b&gt;red&lt;/b&gt;</span> plain</pre>')
    expect(html).not.toContain('\u001b')
  })

  it('draws diff fences by line and keeps their text', () => {
    const text = '@@ -9,2 +9,2 @@\n-<old>\n+new\n same'
    const html = render(fence('diff', text))
    expect(html).toContain('<span class="diff-line is-del" data-nums=" 9   "><span class="diff-mark">-</span>&lt;old&gt;\n</span>')
    expect(html).toContain('data-nums="10 10"')
    // The viewer's find counts in the element's text: it must be the file's.
    for (const t of [text, `${text}\n`, '\n\n+a\n', '']) expect(textOf(renderToStaticMarkup(createElement(DiffText, { text: t })))).toBe(t)
  })

  it('draws tree fences as a tree, malformed ones as code', () => {
    const html = render(fence('tree', 'src/ # code\n  main.ts'))
    expect(html).toContain('role="tree"')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('<span class="md-tree-comment">code</span>')
    const plain = render(fence('tree', 'a\n    b\n  c'))
    expect(plain).not.toContain('role="tree"')
    expect(plain).toContain('<pre>a\n    b\n  c</pre>')
  })

  it('shows front matter above a document only', () => {
    const text = '---\ntitle: My doc\ntags: [a, b]\n---\n# Head'
    const html = doc(text)
    expect(html).toContain('<tr><th scope="row">tags</th><td>a, b</td></tr>')
    expect(html.indexOf('</table>')).toBeLessThan(html.indexOf('<h1'))
    expect(render(text)).not.toContain('md-front-matter')
    expect(doc('---\na: {b\n---\nText')).toContain('<pre>a: {b</pre>')
    expect(doc('# Head')).not.toContain('md-front-matter')
  })
})
