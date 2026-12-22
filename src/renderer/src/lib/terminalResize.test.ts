// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { planResize, REFLOW_LINES } from './terminalResize'

describe('planResize', () => {
  it('applies a change of rows at once', () => {
    expect(planResize({ cols: 80, rows: 24 }, { cols: 80, rows: 30 }, 10000)).toEqual({ now: { cols: 80, rows: 30 } })
  })

  it('applies columns at once while the buffer is short', () => {
    expect(planResize({ cols: 80, rows: 24 }, { cols: 100, rows: 30 }, REFLOW_LINES)).toEqual({ now: { cols: 100, rows: 30 } })
  })

  it('defers columns with a long buffer, rows still at once', () => {
    expect(planResize({ cols: 80, rows: 24 }, { cols: 100, rows: 30 }, REFLOW_LINES + 1)).toEqual({
      now: { cols: 80, rows: 30 },
      later: { cols: 100, rows: 30 },
    })
  })
})
