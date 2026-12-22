// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { storeOps, transferable } from './transfer'

const fs = { provider: 'FileSystem' }
const az = { provider: 'Azure', content: true }

describe('transferable', () => {
  it('accepts FileSystem and content-store panels only', () => {
    expect(transferable(fs)).toBe(true)
    expect(transferable(az)).toBe(true)
    expect(transferable({ provider: 'Registry' })).toBe(false)
    expect(transferable({ provider: 'Azure', content: false })).toBe(false)
  })
})

describe('storeOps', () => {
  it('picks the command family', () => {
    expect(storeOps(fs, fs)).toBe('fs')
    expect(storeOps(fs, az)).toBe('store')
    expect(storeOps(az, fs)).toBe('store')
    expect(storeOps(az, az)).toBe('store')
    expect(storeOps({ provider: 'Archive' }, az)).toBe('archive')
    expect(storeOps(fs, { provider: 'Archive' })).toBe('archive')
    expect(storeOps(fs, { provider: 'Registry' })).toBe('other')
  })
})
