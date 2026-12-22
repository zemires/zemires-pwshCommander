// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { PROVIDER_DEFAULTS, type ProviderKind } from '@shared/agent'
import { PROVIDER_ICONS } from './providerIcons'

describe('provider icons', () => {
  it('has a mark for every provider kind', () => {
    for (const kind of Object.keys(PROVIDER_DEFAULTS) as ProviderKind[]) {
      const icon = PROVIDER_ICONS[kind]
      expect(icon.paths.length, kind).toBeGreaterThan(0)
      for (const p of icon.paths) expect(p.d, kind).toMatch(/^[Mm][\d\s.,\-MmLlHhVvCcSsQqTtAaZz]+$/)
    }
  })
})
