// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { store } from './index'

describe('an outdated, edited copy of the plugin skill', () => {
  const flash = vi.fn()

  beforeEach(() => {
    flash.mockClear()
    store.flash = flash
  })

  it('is told about, once for all folders', () => {
    store.onEvent(1, { t: 'skill', outdated: ['C:\\Users\\x\\.claude\\skills', 'C:\\Users\\x\\.agents\\skills'] })
    expect(flash.mock.calls).toEqual([['Your edited plugin skill for AI agents is outdated. Command palette: Install plugin skill for AI agents…']])
  })

  it('is no news when there is none', () => {
    store.onEvent(1, { t: 'skill', outdated: [] })
    expect(flash).not.toHaveBeenCalled()
  })
})
