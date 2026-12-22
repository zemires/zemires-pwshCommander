// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { Entry, PcDialogField } from '@shared/protocol'
import { fieldLines, insertText, previewSummary } from './form'
import { selectedInOrder } from './entries'

const field = (name: string, inline = false): PcDialogField => ({ name, label: name, type: 'text', default: '', ...(inline ? { inline } : {}) })

describe('plugin form additions (#26)', () => {
  it('puts inline fields on the line before them', () => {
    const lines = fieldLines([field('a'), field('b'), field('c', true), field('d', true), field('e')])
    expect(lines.map((l) => l.map((f) => f.name))).toEqual([['a'], ['b', 'c', 'd'], ['e']])
    // An inline first field (refused by the bridge) still starts a line.
    expect(fieldLines([field('x', true)]).map((l) => l.map((f) => f.name))).toEqual([['x']])
    expect(fieldLines([])).toEqual([])
  })

  it('inserts text at the caret or over the selection', () => {
    expect(insertText('[N]', 3, 3, '_[C]')).toEqual({ value: '[N]_[C]', caret: 7 })
    expect(insertText('abc', 0, 0, 'x')).toEqual({ value: 'xabc', caret: 1 })
    expect(insertText('abcdef', 1, 4, '[E]')).toEqual({ value: 'a[E]ef', caret: 4 })
    // No caret known: at the end; out of range: clamped.
    expect(insertText('ab', null, null, 'c')).toEqual({ value: 'abc', caret: 3 })
    expect(insertText('ab', 9, 12, 'c')).toEqual({ value: 'abc', caret: 3 })
    expect(insertText('ab', 2, 1, 'c')).toEqual({ value: 'abc', caret: 3 })
  })

  it('counts error and warning rows for the preview footer', () => {
    expect(previewSummary(undefined)).toBeNull()
    expect(previewSummary(['changed', 'muted', null])).toBeNull()
    expect(previewSummary(['error', 'changed', 'error', 'warning'])).toBe('2 errors · 1 warning')
    expect(previewSummary(['warning', 'warning'])).toBe('2 warnings')
    expect(previewSummary(['error'])).toBe('1 error')
  })
})

describe('selection order', () => {
  const entries = ['..', 'a', 'b', 'c', 'd'].map((n) => ({ n }) as Entry)

  it('sends the selection in the panel order, not the order it was selected in', () => {
    expect(selectedInOrder(entries, new Set(['d', 'a', 'c']))).toEqual(['a', 'c', 'd'])
    expect(selectedInOrder(entries, new Set(['b']))).toEqual(['b'])
    expect(selectedInOrder(entries, new Set())).toEqual([])
  })

  it('keeps selected names the panel does not show (a filter hides them) at the end', () => {
    expect(selectedInOrder(entries, new Set(['zz', 'c', 'a']))).toEqual(['a', 'c', 'zz'])
  })
})
