// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TOOLBAR_ICONS } from '../src/renderer/src/lib/toolbar'

describe('toolbar icons', () => {
  it('are listed exactly in the default keys.ps1', () => {
    const text = readFileSync(resolve(import.meta.dirname, '../resources/keys.ps1'), 'utf8')
    const block = text.slice(text.indexOf('# Toolbar icons'), text.indexOf('# Chords:'))
    const names = block
      .split('\n')
      .slice(1)
      .flatMap((l) => l.replace(/^#\s*(\w+:)?/, '').trim().split(/\s+/))
      .filter(Boolean)
    expect(names.sort()).toEqual(Object.keys(TOOLBAR_ICONS).sort())
  })
})
