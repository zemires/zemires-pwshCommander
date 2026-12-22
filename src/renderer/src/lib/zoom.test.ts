// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { clampZoom, stepZoom, zoomKey, zoomLabel } from './zoom'

describe('viewer zoom', () => {
  it('steps through the zoom levels and stops at the ends', () => {
    expect(stepZoom(1, 1)).toBe(1.1)
    expect(stepZoom(1, -1)).toBe(0.9)
    expect(stepZoom(1.17, 1)).toBe(1.25) // between steps: the next one
    expect(stepZoom(1.17, -1)).toBe(1.1)
    expect(stepZoom(4, 1)).toBe(4)
    expect(stepZoom(0.25, -1)).toBe(0.25)
  })

  it('clamps and labels', () => {
    expect(clampZoom(9)).toBe(4)
    expect(clampZoom(0.01)).toBe(0.25)
    expect(clampZoom(NaN)).toBe(1)
    expect(zoomLabel(0.333)).toBe('33%')
  })

  it('knows the zoom keys', () => {
    const k = (key: string, code = '', ctrlKey = true): 1 | -1 | 0 | null => zoomKey({ key, code, ctrlKey, altKey: false, metaKey: false })
    expect(k('=')).toBe(1)
    expect(k('+', 'NumpadAdd')).toBe(1)
    expect(k('-')).toBe(-1)
    expect(k('0')).toBe(0)
    expect(k('0', 'Digit0', false)).toBeNull()
    expect(k('g')).toBeNull()
  })
})
