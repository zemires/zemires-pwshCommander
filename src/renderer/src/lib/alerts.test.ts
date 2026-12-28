// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { alertKind, remarkAlerts, type MdNode } from './alerts'

const text = (value: string): MdNode => ({ type: 'text', value })
const quote = (...children: MdNode[]): MdNode => ({ type: 'blockquote', children: [{ type: 'paragraph', children }] })
const run = (q: MdNode): MdNode => {
  remarkAlerts()({ type: 'root', children: [q] })
  return q
}
const classOf = (q: MdNode): unknown => q.data?.hProperties?.className

describe('remarkAlerts', () => {
  it('marks the quote and removes the marker', () => {
    const q = run(quote(text('[!NOTE]\nRead this.')))
    expect(classOf(q)).toEqual(['md-alert', 'md-alert-note'])
    expect(q.children).toEqual([{ type: 'paragraph', children: [text('Read this.')] }])
  })
  it('knows the five kinds in any case', () => {
    for (const k of ['tip', 'Important', 'WARNING', 'cAuTiOn']) expect(classOf(run(quote(text(`[!${k}]\nx`))))).toEqual(['md-alert', `md-alert-${k.toLowerCase()}`])
  })
  it('takes a marker followed by a hard break, markup or another paragraph', () => {
    expect(run(quote(text('[!TIP]'), { type: 'break' }, text('x'))).children?.[0].children).toEqual([text('x')])
    const strong = { type: 'strong', children: [text('b')] }
    expect(run(quote(text('[!TIP]\n'), strong)).children?.[0].children).toEqual([strong])
    const alone = quote(text('[!TIP]'))
    const list = { type: 'list', children: [] }
    alone.children!.push(list)
    expect(run(alone).children).toEqual([list])
  })
  it('leaves other quotes alone', () => {
    for (const q of [quote(text('[!HINT]\nx')), quote(text('[!NOTE] same line')), quote(text('see [!NOTE]\nx')), quote(text('[!NOTE]'), { type: 'strong', children: [] })]) {
      const before = structuredClone(q)
      expect(run(q)).toEqual(before)
    }
  })
  it('finds quotes inside lists', () => {
    const q = quote(text('[!NOTE]\nx'))
    remarkAlerts()({ type: 'root', children: [{ type: 'list', children: [{ type: 'listItem', children: [q] }] }] })
    expect(classOf(q)).toBeDefined()
  })
})

describe('alertKind', () => {
  it('reads the class', () => {
    expect(alertKind('md-alert md-alert-caution')).toBe('caution')
    expect(alertKind('md-alert-other')).toBeNull()
    expect(alertKind(undefined)).toBeNull()
  })
})
