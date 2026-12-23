// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { mergeConfig } from '@shared/config'
import { applyAppTheme } from './appTheme'

describe('appTheme', () => {
  it('defaults to system and keeps only known themes', () => {
    expect(mergeConfig({}).appTheme).toBe('system')
    expect(mergeConfig({ appTheme: 'light' }).appTheme).toBe('light')
    expect(mergeConfig({ appTheme: 'sepia' as never }).appTheme).toBe('system')
  })

  it('sets data-theme for light and dark, and none for system', () => {
    const root = { dataset: {} as DOMStringMap }
    applyAppTheme(root, 'light')
    expect(root.dataset.theme).toBe('light')
    applyAppTheme(root, 'dark')
    expect(root.dataset.theme).toBe('dark')
    applyAppTheme(root, 'system')
    expect('theme' in root.dataset).toBe(false)
  })
})
