// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { mediaUrl } from '@shared/media'
import { Markdown } from '../AgentMarkdown'
import { DocContext, type DocContextValue } from '../DocLinks'
import { anchorIds, docImagePath, docTarget, headingSlug, resolveDocPath } from './docLinks'

const DOC = 'C:\\docs\\guide\\a.md'

describe('resolveDocPath', () => {
  it('resolves relative paths against the document', () => {
    expect(resolveDocPath(DOC, 'b.md')).toBe('C:\\docs\\guide\\b.md')
    expect(resolveDocPath(DOC, './img/x.png')).toBe('C:\\docs\\guide\\img\\x.png')
    expect(resolveDocPath(DOC, '../../x.png')).toBe('C:\\x.png')
    expect(resolveDocPath('\\\\srv\\share\\d\\a.md', '..\\b.md')).toBe('\\\\srv\\share\\b.md')
    expect(resolveDocPath('Az:\\sub\\c\\a.md', 'b.md')).toBe('Az:\\sub\\c\\b.md')
  })
  it('refuses absolute paths, other servers, streams and leaving the drive or share', () => {
    for (const bad of ['', '/x.md', '\\x.md', '//evil/s/x.png', '\\\\evil\\s\\x.png', 'D:\\x.md', 'x.md:stream', '../../../x.md', 'a\u0000.md']) {
      expect(resolveDocPath(DOC, bad), bad).toBeNull()
    }
    expect(resolveDocPath('\\\\srv\\share\\a.md', '../../evil/x.png')).toBeNull()
    expect(resolveDocPath('Some title', 'x.md')).toBeNull()
  })
})

describe('docTarget', () => {
  it('jumps for anchors, also through the document’s own name', () => {
    expect(docTarget(DOC, '#set-up')).toEqual({ kind: 'anchor', anchor: 'set-up' })
    expect(docTarget('', '#%C3%BCber')).toEqual({ kind: 'anchor', anchor: 'über' })
    expect(docTarget(DOC, './A.md#x')).toEqual({ kind: 'anchor', anchor: 'x' })
  })
  it('opens other Markdown files only', () => {
    expect(docTarget(DOC, 'my%20file.md#x')).toEqual({ kind: 'file', path: 'C:\\docs\\guide\\my file.md', anchor: 'x' })
    expect(docTarget(DOC, '../b.markdown?raw=1')).toEqual({ kind: 'file', path: 'C:\\docs\\b.markdown', anchor: '' })
    for (const other of ['setup.exe', 'x.txt', '%5C%5Cevil%5Cs%5Cx.md', '100%.exe', undefined]) expect(docTarget(DOC, other), other).toBeNull()
    expect(docTarget('', 'b.md')).toBeNull()
  })
})

describe('anchors', () => {
  it('slugs headings as GitHub does', () => {
    expect(headingSlug('What’s new in 2.0?')).toBe('whats-new-in-20')
    expect(headingSlug('Copy & move')).toBe('copy--move')
    expect(headingSlug('Über_uns – hier')).toBe('über_uns--hier')
  })
  it('looks for the anchor in any case', () => {
    expect(anchorIds('Setup')).toEqual(['user-content-Setup', 'Setup', 'user-content-setup', 'setup'])
  })
})

describe('a Markdown document', () => {
  const render = (text: string, doc: Partial<DocContextValue> = {}): string =>
    renderToStaticMarkup(
      createElement(
        DocContext.Provider,
        { value: { path: DOC, provider: 'FileSystem', content: false, version: 'v', jump: () => {}, open: () => {}, ...doc } },
        createElement(Markdown, { text, diagrams: true }),
      ),
    )

  it('gives headings ids, repeated ones a number, and keeps <a name>', () => {
    const html = render('# Set `up`\n\n## Set up\n\n<a name="Here"></a>\n\ntext <a id="in"></a>')
    expect(html).toContain('<h1 id="user-content-set-up">')
    expect(html).toContain('<h2 id="user-content-set-up-1">')
    expect(html).toContain('<span id="user-content-Here"></span>')
    expect(html).toContain('<span id="user-content-in"></span>')
  })
  it('makes anchors and Markdown files links, others text', () => {
    const html = render('[a](#x) [b](b.md) [c](c.exe) [w](https://zemires.io)')
    expect(html).toContain('<a class="agent-link" title="#x">a</a>')
    expect(html).toContain('<a class="agent-link" title="C:\\docs\\guide\\b.md">b</a>')
    expect(html).toContain('<span class="agent-link-text">c</span>')
    expect(html).toContain('<a class="agent-link" title="https://zemires.io">w</a>')
    expect(html).not.toContain('href=')
  })
  it('keeps the ids footnotes jump to', () => {
    const html = render('x[^1]\n\n[^1]: note')
    expect(html).toContain('id="user-content-fnref-1"')
    expect(html).toContain('id="user-content-fn-1"')
  })
  it('shows local images, never those of the web', () => {
    const html = render('![20231019_x.jpg](20231019_x.jpg) ![web](https://evil.example/x.png) ![exe](x.exe) ![unc](//evil/s/x.png)')
    expect(html).toContain(`src="${mediaUrl('C:\\docs\\guide\\20231019_x.jpg', 'v')}"`)
    expect(html.match(/<img/g)).toHaveLength(1)
    expect(html).toContain('[image: web]')
    expect(html).toContain('[image: exe]')
    expect(html).toContain('[image: unc]')
    expect(docImagePath(DOC, 'a%20b.png')).toBe('C:\\docs\\guide\\a b.png')
  })
  it('shows no local image without a file behind the text', () => {
    expect(render('![a](a.png)', { path: '', provider: '' })).not.toContain('<img')
  })
})
