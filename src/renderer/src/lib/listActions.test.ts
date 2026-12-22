// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { ListItem } from '@shared/protocol'
import { keepListPlace, listActionMap } from './listActions'

const item = (p: string): ListItem => ({ n: p, d: false, s: 0, m: 0, a: '', p }) as ListItem

describe('listActionMap', () => {
  it('maps actions by normalized chord, a later one winning', () => {
    const m = listActionMap([
      { chord: 'ctrl+k', title: 'A', script: 'a', drop: false },
      { chord: 'Ctrl+K', title: 'B', script: 'b', drop: false },
    ])
    expect([...m.values()].map((a) => a.title)).toEqual(['B'])
  })
})

describe('keepListPlace', () => {
  const old = { items: ['C:\\a', 'C:\\b', 'C:\\c', 'C:\\d'].map(item), cursor: 2, selected: new Set([0, 3]) }

  it('keeps the cursor and the selection on the same paths', () => {
    const items = ['C:\\d', 'C:\\x', 'c:\\C', 'C:\\a'].map(item)
    expect(keepListPlace(old, items)).toEqual({ cursor: 2, selected: new Set([3, 0]) })
  })

  it('keeps the cursor index (clamped) when its item is gone, and drops gone selections', () => {
    expect(keepListPlace(old, ['C:\\a', 'C:\\b'].map(item))).toEqual({ cursor: 1, selected: new Set([0]) })
    expect(keepListPlace(old, [])).toEqual({ cursor: 0, selected: new Set() })
  })

  it('items without a path keep nothing by path', () => {
    const blank = { items: [item(''), item('')], cursor: 1, selected: new Set([0]) }
    expect(keepListPlace(blank, [item(''), item('')])).toEqual({ cursor: 1, selected: new Set() })
  })
})
