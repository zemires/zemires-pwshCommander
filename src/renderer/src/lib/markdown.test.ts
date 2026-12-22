// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { mergeConfig } from '@shared/config'
import { Markdown } from '../AgentMarkdown'
import { languageForFence } from './languages'
import { fenceLanguage, isWebUrl, looksLikeStatement } from './markdown'

const render = (text: string): string => renderToStaticMarkup(createElement(Markdown, { text }))

describe('looksLikeStatement', () => {
  it('takes commands, variables, pipes and parameters', () => {
    for (const s of ['Get-ChildItem -Recurse', 'Set-PcKey F3 view', '$sel | Remove-Item', 'gci -Force', 'dir | sort Length', '$env:PATH', 'Remove-Item'])
      expect(looksLikeStatement(s), s).toBe(true)
  })
  it('leaves names, paths and words plain', () => {
    for (const s of ['foo.txt', 'C:\\temp', 'true', 'keys.ps1', 'src/lib/ps.ts', 'pwsh-commander', '', 'a\nb']) expect(looksLikeStatement(s), s).toBe(false)
  })
})

describe('languageForFence', () => {
  it('maps fence names to highlight.js languages', () => {
    expect(languageForFence('')).toBe('powershell')
    expect(languageForFence('pwsh')).toBe('powershell')
    expect(languageForFence('PowerShell')).toBe('powershell')
    expect(languageForFence('ps1')).toBe('powershell')
    expect(languageForFence('js')).toBe('javascript')
    expect(languageForFence('javascript')).toBe('javascript')
    expect(languageForFence('shell')).toBe('bash')
    expect(languageForFence('console')).toBe('bash')
    expect(languageForFence('c#')).toBe('csharp')
    expect(languageForFence('yml')).toBe('yaml')
    expect(languageForFence('python {title=x}')).toBe('python')
  })
  it('gives null for plain text and unknown languages', () => {
    expect(languageForFence('text')).toBeNull()
    expect(languageForFence('output')).toBeNull()
    expect(languageForFence('brainfuck')).toBeNull()
  })
})

describe('syntaxTheme', () => {
  it('defaults to powershell and keeps only known themes', () => {
    expect(mergeConfig({}).syntaxTheme).toBe('powershell')
    expect(mergeConfig(null).syntaxTheme).toBe('powershell')
    expect(mergeConfig({ syntaxTheme: 'vs-dark' }).syntaxTheme).toBe('vs-dark')
    expect(mergeConfig({ syntaxTheme: 'monokai' as never }).syntaxTheme).toBe('powershell')
  })
})

describe('helpers', () => {
  it('isWebUrl accepts http(s) only', () => {
    expect(isWebUrl('https://zemires.io/x')).toBe(true)
    expect(isWebUrl('http://localhost:3000')).toBe(true)
    expect(isWebUrl('file:///C:/x')).toBe(false)
    expect(isWebUrl('javascript:alert(1)')).toBe(false)
    expect(isWebUrl(undefined)).toBe(false)
  })
  it('fenceLanguage reads the language class', () => {
    expect(fenceLanguage('language-powershell')).toBe('powershell')
    expect(fenceLanguage('x language-c# y')).toBe('c#')
    expect(fenceLanguage(undefined)).toBeNull()
  })
})

describe('Markdown', () => {
  it('renders GFM tables with alignment', () => {
    const html = render('| Name | Size |\n| :--- | ---: |\n| a.txt | 12 |\n| `b \\| c` | 3 |')
    expect(html).toContain('<div class="agent-table-wrap"><table class="agent-table">')
    expect(html).toContain('<th style="text-align:right">Size</th>')
    expect(html).toContain('<td style="text-align:right">12</td>')
    expect(html).toContain('<code>b | c</code>')
  })
  it('renders emphasis, quotes, rules, nested and task lists', () => {
    const html = render('*it* **bold** ~~gone~~\n\n> quoted\n\n---\n\n- a\n  - b\n- [x] done\n\n1. one\n2. two')
    expect(html).toContain('<em>it</em>')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<del>gone</del>')
    expect(html).toContain('<blockquote>')
    expect(html).toContain('<hr/>')
    expect(html).toMatch(/<li>a\s*<ul>\s*<li>b<\/li>/)
    expect(html).toContain('<input type="checkbox" disabled="" checked=""/>')
    expect(html).toContain('<ol>')
  })
  it('keeps a paragraph\'s line breaks as text (shown by white-space: pre-wrap)', () => {
    expect(render('one\ntwo\n\nthree')).toBe('<p>one\ntwo</p>\n<p>three</p>')
  })
  it('renders headings', () => {
    expect(render('# Title\n\n### Sub')).toBe('<h1>Title</h1>\n<h3>Sub</h3>')
  })
  it('renders fences as code blocks, an unclosed one too', () => {
    const html = render('```powershell\nGet-ChildItem\n```')
    expect(html).toContain('<div class="agent-code">')
    expect(html).toContain('<pre>Get-ChildItem</pre>')
    expect(render('text\n\n```js\nlet a = 1\nlet b')).toContain('<pre>let a = 1\nlet b</pre>')
  })
  it('skips raw HTML', () => {
    const html = render('<script>alert(1)</script>\n\nhi <b onclick="x">there</b> <img src="https://x/y.png">')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<b')
    expect(html).not.toContain('<img')
    expect(html).toContain('hi')
  })
  it('never loads images and never navigates on links', () => {
    const html = render('![chart](https://evil.example/leak?d=1) [site](https://zemires.io) [bad](javascript:alert(1))')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('href=')
    expect(html).toContain('[image: chart]')
    expect(html).toContain('<a class="agent-link" title="https://zemires.io">site</a>')
    expect(html).toContain('<span class="agent-link-text">bad</span>')
  })
})
