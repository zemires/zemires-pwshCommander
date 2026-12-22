// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { comboOptions, comboStart } from './combo'

const FONTS = ['Arial', 'Cascadia Code', 'Cascadia Mono', 'Consolas', 'Segoe UI', 'Segoe UI Mono', 'Arial']

describe('combo', () => {
  it('shows every option when opened, whatever the field holds', () => {
    expect(comboOptions(FONTS, 'Cascadia Mono', false)).toEqual(['Arial', 'Cascadia Code', 'Cascadia Mono', 'Consolas', 'Segoe UI', 'Segoe UI Mono'])
  })

  it('filters while typing, prefix matches first', () => {
    expect(comboOptions(FONTS, 'mono', true)).toEqual(['Cascadia Mono', 'Segoe UI Mono'])
    expect(comboOptions(FONTS, 'co', true)).toEqual(['Consolas', 'Cascadia Code'])
    expect(comboOptions(FONTS, '  ', true)).toHaveLength(6)
    expect(comboOptions(FONTS, 'zzz', true)).toEqual([])
  })

  it('highlights the current value', () => {
    const shown = comboOptions(FONTS, '', false)
    expect(comboStart(shown, 'cascadia mono')).toBe(2)
    expect(comboStart(shown, 'Other')).toBe(0)
    expect(comboStart([], 'x')).toBe(-1)
  })
})
