// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { cellRange, findUrls } from './terminalLinks'

describe('terminal links', () => {
  it('finds http(s) URLs and where they are', () => {
    expect(findUrls('see https://zemires.io/a?b=1#c and HTTP://x.ch')).toEqual([
      { start: 4, end: 30, url: 'https://zemires.io/a?b=1#c' },
      { start: 35, end: 46, url: 'HTTP://x.ch' },
    ])
  })

  it('leaves out sentence punctuation, quotes and brackets the URL did not open', () => {
    expect(findUrls('Go to https://x.ch/a.').map((m) => m.url)).toEqual(['https://x.ch/a'])
    expect(findUrls("'https://x.ch/a'").map((m) => m.url)).toEqual(['https://x.ch/a'])
    expect(findUrls('(see https://x.ch/a)').map((m) => m.url)).toEqual(['https://x.ch/a'])
    expect(findUrls('https://en.wikipedia.org/wiki/Foo_(bar)').map((m) => m.url)).toEqual([
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ])
    expect(findUrls('`https://x.ch`, <https://y.ch>').map((m) => m.url)).toEqual(['https://x.ch', 'https://y.ch'])
  })

  it('needs a host and a web scheme', () => {
    expect(findUrls('https:// file:///C:/x ftp://x.ch myhttps://x')).toEqual([])
  })

  it('maps text indexes to cells of a wrapped line', () => {
    // A line of 10 columns starting on row 4 (0-based): index 8..13 spans rows 5 and 6 (1-based).
    expect(cellRange(8, 14, 4, 10)).toEqual({ start: { x: 9, y: 5 }, end: { x: 4, y: 6 } })
  })
})
