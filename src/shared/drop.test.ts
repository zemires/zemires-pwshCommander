// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { effectAllowedOf, parseNativeDrag } from './drop'

describe('parseNativeDrag', () => {
  it('reads hover messages', () => {
    expect(parseNativeDrag({ pcDrag: 'over', x: 10.5, y: 20, shift: true, effects: 3, kind: 'virtual' })).toEqual({
      pcDrag: 'over',
      x: 10.5,
      y: 20,
      shift: true,
      effects: 3,
      kind: 'virtual',
    })
    expect(parseNativeDrag({ pcDrag: 'enter', x: 1, y: 2, effects: 1 })).toMatchObject({ kind: 'files', shift: false })
    expect(parseNativeDrag({ pcDrag: 'leave', x: 'junk' })).toEqual({ pcDrag: 'leave' })
  })

  it('reads drops of paths and of virtual files', () => {
    expect(parseNativeDrag({ pcDrag: 'drop', x: 1, y: 2, effects: 3, effect: 1, paths: ['C:\\a', 3, ''] })).toEqual({
      pcDrag: 'drop',
      x: 1,
      y: 2,
      shift: false,
      effects: 3,
      effect: 1,
      paths: ['C:\\a'],
      drop: null,
    })
    const d = parseNativeDrag({ pcDrag: 'drop', x: 1, y: 2, effects: 3, effect: 2, drop: { id: 4, names: ['Re: a.msg'], move: true } })
    expect(d).toMatchObject({ paths: [], drop: { id: 4, names: ['Re: a.msg'], move: true } })
    expect(parseNativeDrag({ pcDrag: 'drop', x: 1, y: 2, effects: 3, drop: { id: 0 } })).toMatchObject({ effect: 0, drop: null })
  })

  it('ignores everything else', () => {
    expect(parseNativeDrag(null)).toBeNull()
    expect(parseNativeDrag('pcDrag')).toBeNull()
    expect(parseNativeDrag({ pcPaths: 1 })).toBeNull()
    expect(parseNativeDrag({ pcDrag: 'over', x: 1, y: Number.NaN, effects: 1 })).toBeNull()
    expect(parseNativeDrag({ pcDrag: 'drag', x: 1, y: 1, effects: 1 })).toBeNull()
  })
})

describe('effectAllowedOf', () => {
  it('names the DROPEFFECT bits as HTML does', () => {
    expect(effectAllowedOf(0)).toBe('none')
    expect(effectAllowedOf(1)).toBe('copy')
    expect(effectAllowedOf(2)).toBe('move')
    expect(effectAllowedOf(3)).toBe('copyMove')
    expect(effectAllowedOf(5)).toBe('copyLink')
    expect(effectAllowedOf(6)).toBe('linkMove')
    expect(effectAllowedOf(7)).toBe('all')
  })
})
