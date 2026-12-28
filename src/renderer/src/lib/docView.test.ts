// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { columnWidths, docKind, parseCsv, parseFrontMatter, sniffDelimiter, splitFrontMatter } from './docView'

describe('docKind', () => {
  it('knows Markdown, CSV and TSV by extension', () => {
    expect(docKind('C:\\docs\\README.md')).toBe('markdown')
    expect(docKind('a.MARKDOWN')).toBe('markdown')
    expect(docKind('rules.mdc')).toBe('markdown')
    // Holds JSX.
    expect(docKind('page.mdx')).toBeNull()
    expect(docKind('C:\\x.zip\\data.csv')).toBe('csv')
    expect(docKind('t.tsv')).toBe('tsv')
    expect(docKind('notes.txt')).toBeNull()
    expect(docKind('C:\\md\\noext')).toBeNull()
  })
})

describe('parseCsv', () => {
  it('splits rows and fields', () => {
    expect(parseCsv('a,b\r\n1,2\n3,4\r5,6', ',')).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['3', '4'],
      ['5', '6'],
    ])
  })

  it('reads quoted fields with delimiters, quotes and line ends (RFC 4180)', () => {
    expect(parseCsv('"x, y","say ""hi""","two\r\nlines"\n', ',')).toEqual([['x, y', 'say "hi"', 'two\r\nlines']])
  })

  it('keeps empty fields, drops a BOM and the last empty line', () => {
    expect(parseCsv('\ufeffa,,c\n,\n', ',')).toEqual([
      ['a', '', 'c'],
      ['', ''],
    ])
    expect(parseCsv('', ',')).toEqual([])
  })

  it('stops at maxRows', () => {
    expect(parseCsv('1\n2\n3\n', ',', 2)).toEqual([['1'], ['2']])
  })

  it('treats a quote inside an unquoted field as text', () => {
    expect(parseCsv('5" disk,ok', ',')).toEqual([['5" disk', 'ok']])
  })
})

describe('sniffDelimiter', () => {
  it('finds the delimiter that splits lines evenly', () => {
    expect(sniffDelimiter('a,b,c\n1,2,3\n4,5,6\n')).toBe(',')
    expect(sniffDelimiter('Name;Preis\nÄpfel;2,50\nBirnen;3,10\n')).toBe(';')
    expect(sniffDelimiter('a\tb\n1\t2\n3\t4\n')).toBe('\t')
    expect(sniffDelimiter('a|b\n1|2\n')).toBe('|')
  })

  it('is not fooled by delimiters inside quotes', () => {
    expect(sniffDelimiter('"a;b";c\n"1;2";3\n"x;y";z\n', ',')).toBe(';')
  })

  it('keeps the preferred one without evidence or on a tie', () => {
    expect(sniffDelimiter('just one column\nanother\n', '\t')).toBe('\t')
    expect(sniffDelimiter('a,b;c\n1,2;3\n', ';')).toBe(';')
  })
})

describe('columnWidths', () => {
  it('sizes columns from their longest cells, within bounds', () => {
    expect(columnWidths([['id', 'a very long description that goes on and on and on'], ['12345', 'x'], ['1']], 3, 20)).toEqual([5, 20])
  })
})

describe('splitFrontMatter', () => {
  it('takes a block at the very start off the text', () => {
    expect(splitFrontMatter('---\ntitle: A\n---\n# Head\n')).toEqual({ front: { rows: [['title', 'A']], source: 'title: A' }, body: '# Head\n' })
    expect(splitFrontMatter('\ufeff---\r\ntitle: A\r\n--- \r\nText')).toEqual({ front: { rows: [['title', 'A']], source: 'title: A' }, body: 'Text' })
    expect(splitFrontMatter('---\na: 1\n...')).toEqual({ front: { rows: [['a', '1']], source: 'a: 1' }, body: '' })
    expect(splitFrontMatter('---\n---\nText')).toEqual({ front: { rows: [], source: '' }, body: 'Text' })
  })
  it('leaves other texts alone', () => {
    for (const text of ['# Head\n---\na: 1\n---\n', '\n---\na: 1\n---\n', '---\na: 1\n', '----\na: 1\n----\n', '--- a: 1\n---\n', '']) {
      expect(splitFrontMatter(text)).toEqual({ front: null, body: text })
    }
  })
  it('gives the source when it cannot be read', () => {
    expect(splitFrontMatter('---\njust text\n---\nBody')).toEqual({ front: { rows: null, source: 'just text' }, body: 'Body' })
  })
})

describe('parseFrontMatter', () => {
  it('reads scalars, quotes and comments', () => {
    expect(parseFrontMatter('# head\ntitle: My file # really\nurl: https://x.ch/#a\n"a b": "x # \\"y\\""\nit: \'it\'\'s\'\nempty:\nog:title: T\ndate: 2026-12-28 10:30')).toEqual([
      ['title', 'My file'],
      ['url', 'https://x.ch/#a'],
      ['a b', 'x # "y"'],
      ['it', "it's"],
      ['empty', ''],
      ['og:title', 'T'],
      ['date', '2026-12-28 10:30'],
    ])
  })
  it('joins lists', () => {
    expect(parseFrontMatter('a: [x, "y, z", 3]\nb:\n  - one\n  - \'two\' # 2\nc:\n- three\nd: []')).toEqual([
      ['a', 'x, y, z, 3'],
      ['b', 'one, two'],
      ['c', 'three'],
      ['d', ''],
    ])
  })
  it('names nested maps key.sub', () => {
    expect(parseFrontMatter('author:\n  name: A\n  links:\n    web: x.ch\n    tags: [p, q]\nlast: 1')).toEqual([
      ['author.name', 'A'],
      ['author.links.web', 'x.ch'],
      ['author.links.tags', 'p, q'],
      ['last', '1'],
    ])
  })
  it('reads text blocks', () => {
    expect(parseFrontMatter('a: |\n  one\n  # two\n\n  three\nb: >-\n  one\n  two\nc: x')).toEqual([
      ['a', 'one\n# two\n\nthree'],
      ['b', 'one two'],
      ['c', 'x'],
    ])
  })
  it('gives null for anything else', () => {
    for (const s of ['text', 'a: {b: 1}', 'a: [1, 2', 'a: "open', 'a: &x 1', 'a: !!str 1', 'a:\n  - b: 1', 'a: b: c', 'a: 1\n  b: 2', 'a:\n    b: 1\n  c: 2', 'a:\n\tb: 1', '- a\n- b', '  a: 1\nb: 2', 'a: one\n  two']) {
      expect(parseFrontMatter(s), s).toBeNull()
    }
  })
})
