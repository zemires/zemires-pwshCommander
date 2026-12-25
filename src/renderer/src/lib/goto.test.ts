// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { SearchPlace } from '@shared/ipc'
import { fullPath, isWithin, resultPieces, startPlace, statusText } from './goto'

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
    const s = { total: 3, files: 1200, busy: false, started: true, text: 'x' }
    expect(statusText(s)).toBe('3 of 1 200 files')
    expect(statusText({ ...s, text: ' ' })).toBe('1 200 files')
    expect(statusText({ ...s, busy: true })).toBe('3 of 1 200 files, updating…')
    expect(statusText({ ...s, busy: true, files: 0 })).toBe('Reading file names…')
    expect(statusText({ ...s, started: false })).toBe('Reading file names…')
  })
})
