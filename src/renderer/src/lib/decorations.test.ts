// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { SELECTION_COLORS } from '@shared/config'
import type { DecorateEvent, Entry, PluginColumn } from '@shared/protocol'
import { applyDecorate, carryOver, fileColor, fileStyleProps, remapEntries, SELECTION_SWAP, unionTags } from './decorations'

const entry = (n: string, c?: string[]): Entry => ({ n, d: false, s: 1, m: 0, a: '', ...(c ? { c } : {}) })

const event = (over: Partial<DecorateEvent> = {}): DecorateEvent => ({
  t: 'decorate',
  ids: ['1-1'],
  path: 'C:\\repo',
  columns: {},
  palette: [],
  styles: [],
  tags: [],
  status: '',
  title: '',
  errors: {},
  ...over,
})

const cols: PluginColumn[] = [
  { name: 'Size2', width: 4, align: 'right' },
  { name: 'Git', width: 2, align: 'left', deferred: true },
]

describe('applyDecorate', () => {
  it('fills deferred cells and styles by index, leaving other columns alone', () => {
    const raw = [entry('a.txt', ['1', '']), entry('b.txt', ['2', ''])]
    const out = applyDecorate(raw, cols, event({ columns: { Git: [[1, ' M']] }, palette: [{ c: 'yellow' }], styles: [[1, 0]] }))
    expect(out[0]).toBe(raw[0])
    expect(out[1].c).toEqual(['2', ' M'])
    expect(out[1].st).toEqual({ c: 'yellow' })
  })

  it('clears what the new answer no longer has', () => {
    const raw = [{ ...entry('a.txt', ['1', '??']), st: { c: 'green' } }]
    const out = applyDecorate(raw, cols, event())
    expect(out[0].c).toEqual(['1', ''])
    expect(out[0].st).toBeUndefined()
  })

  it('ignores cells of columns the listing does not have', () => {
    const raw = [entry('a.txt', ['1', ''])]
    expect(applyDecorate(raw, cols, event({ columns: { Other: [[0, 'x']] } }))[0]).toBe(raw[0])
  })
})

describe('carryOver', () => {
  it('keeps deferred cells and styles by name until the new event', () => {
    const prev = [{ ...entry('a.txt', ['1', ' M']), st: { c: 'yellow' } }, entry('gone.txt', ['1', '??'])]
    const next = [entry('new.txt', ['3', '']), entry('a.txt', ['5', ''])]
    const out = carryOver(prev, cols, next, cols)
    expect(out[0]).toBe(next[0])
    expect(out[1].c).toEqual(['5', ' M'])
    expect(out[1].st).toEqual({ c: 'yellow' })
  })

  it('carries cells only of columns both listings have', () => {
    const prev = [entry('a.txt', ['1', ' M'])]
    const next = [entry('a.txt', ['1'])]
    expect(carryOver(prev, cols, next, [cols[0]])[0]).toBe(next[0])
  })
})

describe('remapEntries', () => {
  it('replaces changed entries and keeps the rest, ".." included', () => {
    const up = entry('..')
    const raw = [entry('a'), entry('b')]
    const after = [raw[0], entry('b', ['x'])]
    const out = remapEntries([up, raw[1], raw[0]], raw, after)
    expect(out[0]).toBe(up)
    expect(out[1]).toBe(after[1])
    expect(out[2]).toBe(raw[0])
  })
})

describe('styles', () => {
  it('maps colours to theme variables, the terminal palette or hex', () => {
    expect(fileColor('yellow')).toBe('var(--tag-yellow)')
    expect(fileColor('ansi:9')).toBe('var(--ansi-9)')
    expect(fileColor('#c586c0')).toBe('#c586c0')
    expect(fileColor('default')).toBeUndefined()
    expect(fileColor('url(x)')).toBeUndefined()
  })

  it('gives tag colours as classes, other colours in --fc', () => {
    expect(fileStyleProps({ c: 'red', b: true, d: true })).toEqual({ className: 'has-fc fc-red fs-b fs-d' })
    expect(fileStyleProps({ c: '#112233' })).toEqual({ className: 'has-fc', style: { '--fc': '#112233' } })
    expect(fileStyleProps({ c: 'ansi:9' })).toEqual({ className: 'has-fc', style: { '--fc': 'var(--ansi-9)' } })
    expect(fileStyleProps({ i: true })).toEqual({ className: 'fs-i' })
    expect(fileStyleProps(undefined)).toEqual({ className: '' })
  })

  it('swaps a file colour equal to the selection colour for a neighbour (app.css: tests/fileColors.test.ts)', () => {
    for (const c of SELECTION_COLORS) {
      const to = SELECTION_SWAP[c]
      expect(to, c).toBeTruthy()
      // Never the selection colour itself, never the focus cyan.
      expect(to).not.toBe(c)
      expect(to).not.toBe('blue')
    }
  })

  it('unites tags in lower case', () => {
    expect(unionTags(['git'], ['Git', 'git-status'])).toEqual(['git', 'git-status'])
  })
})
