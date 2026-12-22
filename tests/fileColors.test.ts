// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SELECTION_COLORS } from '../src/shared/config'
import { SELECTION_SWAP } from '../src/renderer/src/lib/decorations'

describe('file colours (Register-PcColor)', () => {
  it('swap a colour equal to the selection colour in app.css as SELECTION_SWAP says', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/renderer/src/app.css'), 'utf8')
    const rules = Object.fromEntries(
      [...css.matchAll(/:root\[data-sel='(\w+)'\] \.fc-(\w+) \{ --fc: var\(--tag-(\w+)\); \}/g)].map((m) => [m[1], [m[2], m[3]]]),
    )
    expect(rules).toEqual(Object.fromEntries(SELECTION_COLORS.map((c) => [c, [c, SELECTION_SWAP[c]]])))
    for (const c of SELECTION_COLORS) expect(css).toContain(`.fc-${c} { --fc: var(--tag-${c}); }`)
  })
})
