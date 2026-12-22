// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { mediaUrl, mimeFor } from './media'

describe('tauri media URLs', () => {
  it('point at the pcmedia protocol as WebView2 serves it', () => {
    expect(mediaUrl('C:\\a b\\#1.jpg')).toBe('http://pcmedia.localhost/C%3A%5Ca%20b%5C%231.jpg')
    expect(mediaUrl('C:\\x.mp4', 'v1.2')).toBe('http://pcmedia.localhost/C%3A%5Cx.mp4?v=v1.2')
  })

  it('keep everything else of the shared module', () => {
    expect(mimeFor('.png')).toBe('image/png')
  })
})
