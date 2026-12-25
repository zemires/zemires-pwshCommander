// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { SearchPlace } from '@shared/ipc'
import type { ViewerRequest } from '@shared/viewer'
import { emptyText, fullPath, groupTitle, isWithin, linePieces, loadPreview, parseAsked, resultPieces, startPlace, statusText } from './goto'
import { toBase64 } from './hex'
import { lineRange, lineStart } from './textRanges'

const place = (kind: SearchPlace['kind'], root: string, git = kind === 'git'): SearchPlace => ({ kind, root, git })
const item = (p: string, h: [number, number][] = []) => ({ p, s: 1, m: 0, h })

describe('go to file: what is indexed', () => {
  it('asks except for git work trees and cloud folders', () => {
    expect(startPlace(place('git', 'D:\\r'), []).ask).toBe(false)
    expect(startPlace(place('cloud', 'C:\\OneDrive'), []).ask).toBe(false)
    expect(startPlace(place('folder', 'D:\\x'), []).ask).toBe(true)
    expect(startPlace(place('drive', 'D:\\', true), []).ask).toBe(true)
    expect(startPlace(place('network', '\\\\s\\share', true), []).ask).toBe(true)
  })

  it('does not ask again in a folder agreed to, and uses its index', () => {
    expect(startPlace(place('folder', 'D:\\x\\sub'), ['D:\\x'])).toEqual({ place: place('folder', 'D:\\x'), ask: false })
    expect(startPlace(place('folder', 'D:\\xy'), ['D:\\x']).ask).toBe(true)
    // A repository below keeps its own root.
    expect(startPlace(place('network', 'Z:\\all\\repo', true), ['Z:\\all'])).toEqual({ place: place('network', 'Z:\\all\\repo', true), ask: false })
  })

  it('knows folders above and below', () => {
    expect(isWithin('D:\\Dev\\Repo', 'd:/dev')).toBe(true)
    expect(isWithin('D:\\Dev', 'D:\\Dev\\')).toBe(true)
    expect(isWithin('D:\\x', 'D:\\')).toBe(true)
    expect(isWithin('D:\\Device', 'D:\\Dev')).toBe(false)
    expect(isWithin('D:\\Dev', '')).toBe(false)
  })
})

describe('go to file: results', () => {
  it('gives full paths, at a drive root too', () => {
    expect(fullPath('D:\\r', item('a/b.ts'))).toBe('D:\\r\\a\\b.ts')
    expect(fullPath('D:\\', item('b.ts'))).toBe('D:\\b.ts')
  })

  it('marks the matched parts in name and folder', () => {
    expect(resultPieces(item('src/store/goto.ts', [[4, 6], [10, 12]]))).toEqual({
      folder: [{ text: 'src\\', hit: false }, { text: 'st', hit: true }, { text: 'ore', hit: false }],
      name: [{ text: 'go', hit: true }, { text: 'to.ts', hit: false }],
    })
    expect(resultPieces(item('a.ts'))).toEqual({ folder: [], name: [{ text: 'a.ts', hit: false }] })
  })

  it('counts bytes, not characters, before a match', () => {
    // ü: two bytes; 😀: four bytes, two UTF-16 units.
    expect(resultPieces(item('ü/😀ab', [[7, 8]])).name).toEqual([{ text: '😀', hit: false }, { text: 'a', hit: true }, { text: 'b', hit: false }])
  })

  it('says what is going on', () => {
    const s = { total: 3, files: 1200, busy: false, started: true, more: false, text: 'x' }
    expect(statusText(s)).toBe('3 of 1 200 files')
    expect(statusText({ ...s, text: ' ' })).toBe('1 200 files')
    expect(statusText({ ...s, busy: true })).toBe('3 of 1 200 files, updating…')
    expect(statusText({ ...s, busy: true, files: 0 })).toBe('Reading file names…')
    expect(statusText({ ...s, started: false })).toBe('Reading file names…')
  })
})

describe('go to file: what is typed', () => {
  it('knows text, a line and names', () => {
    expect(parseAsked('/a: 1')).toEqual({ kind: 'text', text: 'a: 1', line: null })
    expect(parseAsked('@Store ')).toEqual({ kind: 'definitions', text: 'Store', line: null })
    expect(parseAsked('src/@types')).toEqual({ kind: 'files', text: 'src/@types', line: null })
    expect(parseAsked('panel.ts:120')).toEqual({ kind: 'files', text: 'panel.ts', line: 120 })
    expect(parseAsked('panel.ts:120:7 ')).toEqual({ kind: 'files', text: 'panel.ts', line: 120 })
    for (const t of ['panel.ts', 'panel.ts:', ':12', 'a:0', 'src/a']) expect(parseAsked(t)).toEqual({ kind: 'files', text: t, line: null })
  })

  it('says how the text search is going', () => {
    const s = { total: 2, files: 9, busy: false, started: true, more: false, text: '/abc' }
    expect(statusText(s)).toBe('2 matches')
    expect(statusText({ ...s, total: 1 })).toBe('1 match')
    expect(statusText({ ...s, total: 100, more: true })).toBe('100+ matches')
    expect(statusText({ ...s, busy: true })).toBe('2 matches, preparing text search…')
    expect(statusText({ ...s, text: '/ab' })).toBe('Text in files: at least 3 letters')
    expect(statusText({ ...s, text: '@abc' })).toBe('2 definitions')
    expect(statusText({ ...s, total: 1, text: '@abc' })).toBe('1 definition')
    expect(statusText({ ...s, text: '@ab' })).toBe('Definitions: at least 3 letters')
  })

  it('says why nothing is found', () => {
    const empty = (typed: string, more = false): string => emptyText(parseAsked(typed), more)
    expect(empty('x')).toBe('No file matches.')
    expect(empty('/ab')).toContain('Type the text')
    expect(empty('/abc')).toBe('No file has this text.')
    expect(empty('@ab')).toContain('name of a function')
    expect(empty('@abc')).toContain('PowerShell')
    for (const typed of ['/abc', '@abc']) expect(empty(typed, true)).toContain('so far')
  })

  it('marks the match in its line', () => {
    expect(linePieces({ p: 'a', s: 1, m: 0, l: 3, t: 'grün Nadel', h: [[6, 11]] })).toEqual([{ text: 'grün ', hit: false }, { text: 'Nadel', hit: true }])
  })
})

describe('go to file: the preview at a line', () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `line ${i + 1} ü`)
  const whole = lines.join('\r\n')
  const bytes = new TextEncoder().encode(whole)
  const asked: string[] = []
  const request = (async (op: string, a: { max?: number; offset?: number; length?: number }) => {
    asked.push(op)
    if (op === 'readRange') return { path: '', size: bytes.length, offset: a.offset, data: toBase64(bytes.subarray(a.offset!, a.offset! + a.length!)) }
    return { path: '', size: bytes.length, binary: false, truncated: a.max! < bytes.length, text: new TextDecoder().decode(bytes.subarray(0, a.max)) }
  }) as unknown as ViewerRequest
  const at = (text: string, n: number): string => text.slice(...lineRange(text, n)!)

  it('reads only the start for a line in it', async () => {
    asked.length = 0
    const p = await loadPreview(request, 'f', 40, 0)
    expect([p.first, at(p.text!, 40), asked]).toEqual([1, 'line 40 ü', ['read']])
  })

  it('reads around the offset of a line further down', async () => {
    const line = 15000
    const offset = new TextEncoder().encode(`${lines.slice(0, line - 1).join('\r\n')}\r\n`).length
    asked.length = 0
    const p = await loadPreview(request, 'f', line, offset)
    expect(p.first).toBeGreaterThan(1)
    expect([at(p.text!, 1), at(p.text!, line - p.first + 1)]).toEqual([`line ${p.first} ü`, 'line 15000 ü'])
    expect(asked).toEqual(['read', 'readRange'])
  })

  it('finds a typed line without an offset, and shows the start when there is none', async () => {
    const p = await loadPreview(request, 'f', 19990, null)
    expect(at(p.text!, 19990 - p.first + 1)).toBe('line 19990 ü')
    expect((await loadPreview(request, 'f', 999999, null)).first).toBe(1)
  })

  it('counts lines', () => {
    expect([lineStart('a\nb', 1), lineStart('a\nb', 2), lineStart('a\nb', 3)]).toEqual([0, 2, -1])
    expect(lineRange('a\r\nbc\r\n', 2)).toEqual([3, 5])
    expect(lineRange('a\n\nb', 2)).toEqual([2, 2])
  })
})

describe('go to file: suggestions', () => {
  it('has a heading above the first of each kind', () => {
    const row = (p: string, w?: 'opened' | 'changed') => ({ p, s: 1, m: 1, h: [], w })
    const items = [row('a', 'opened'), row('b', 'opened'), row('c', 'changed'), row('d', 'changed')]
    expect(items.map((_, i) => groupTitle(items, i))).toEqual(['Opened recently', null, 'Changed in git', null])
    expect(groupTitle([row('a')], 0)).toBeNull()
  })
})
