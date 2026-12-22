// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { isShortcut, shortcutStep } from './shortcut'

describe('shortcuts (#134)', () => {
  it('recognizes .lnk files, case-insensitively', () => {
    expect(isShortcut('Projects.lnk')).toBe(true)
    expect(isShortcut('A.LNK')).toBe(true)
    expect(isShortcut('lnk.txt')).toBe(false)
    expect(isShortcut('x.url')).toBe(false)
  })

  it('opens a folder target in the panel', () => {
    expect(shortcutStep({ target: 'C:\\src', kind: 'folder' })).toEqual({ kind: 'load', path: 'C:\\src' })
  })

  it('opens a zip target like a folder', () => {
    expect(shortcutStep({ target: 'C:\\b\\backup.ZIP', kind: 'file' })).toEqual({ kind: 'load', path: 'C:\\b\\backup.ZIP' })
    expect(shortcutStep({ target: 'C:\\b\\x.tar.gz', kind: 'file' })).toEqual({ kind: 'load', path: 'C:\\b\\x.tar.gz' })
  })

  it('opens other targets with the shortcut itself', () => {
    expect(shortcutStep({ target: 'C:\\a\\doc.txt', kind: 'file' })).toEqual({ kind: 'open' })
    expect(shortcutStep({ target: 'C:\\app.exe', kind: 'file' })).toEqual({ kind: 'open' })
    expect(shortcutStep({ target: null, kind: 'other' })).toEqual({ kind: 'open' })
  })

  it('says when the target is gone', () => {
    expect(shortcutStep({ target: 'D:\\old', kind: 'missing' })).toEqual({
      kind: 'flash',
      message: "The shortcut's target no longer exists: D:\\old",
    })
  })
})
