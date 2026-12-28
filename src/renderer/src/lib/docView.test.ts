// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { columnWidths, docKind, parseCsv, sniffDelimiter } from './docView'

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
