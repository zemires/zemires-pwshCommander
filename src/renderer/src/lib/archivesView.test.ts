// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { formatFileHead } from './agentTools'
import { sizeText } from './entries'
import { BlockCache, startSize } from './hex'

// The start of a large compressed file (dump.sql.gz) comes without the size of the whole.
describe('a file whose size is not known', () => {
  it('says so instead of 0 or -1 bytes', () => {
    expect(sizeText(1234567)).toMatch(/^1\s234\s567 B$/)
    expect(sizeText(-1)).toBe('Size not known')
    const h = { path: 'C:\\d.gz\\d', size: -1, truncated: true, binary: false, text: 'abc' }
    expect(formatFileHead(h)).toBe('C:\\d.gz\\d (size not known, only the beginning is shown)\n\nabc')
  })

  it('opens in the hex view, which gets the size with the first block', async () => {
    const cache = new BlockCache((offset) => Promise.resolve({ size: 200_000, offset, bytes: new Uint8Array(65536) }), () => {}, startSize(-1))
    cache.want(0, 1)
    await new Promise((d) => setTimeout(d, 0))
    expect(cache.size).toBe(200_000)
    expect(startSize(0)).toBe(0)
  })
})
