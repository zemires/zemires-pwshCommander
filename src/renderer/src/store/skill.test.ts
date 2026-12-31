// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { store } from './index'

const TEXT = 'Your edited plugin skill for AI agents is outdated. Command palette: Install plugin skill for AI agents…'

describe('an outdated, edited copy of the plugin skill', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // The node test environment has no window; flash uses its timer.
    vi.stubGlobal('window', { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms) })
    Object.assign(store, { skillDue: false, introDue: false, prompted: true, licenceDecided: true, licenceAsk: null })
    store.set({ dialog: null, message: null })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const told = (outdated = ['C:\\Users\\x\\.claude\\skills']): void => store.onEvent(1, { t: 'skill', outdated })
  const soon = (): string | null => {
    vi.advanceTimersByTime(1)
    return store.state.message
  }

  it('is told about, once for all folders', () => {
    told()
    told(['C:\\Users\\x\\.agents\\skills'])
    expect(soon()).toBe(TEXT)
    vi.advanceTimersByTime(6000)
    expect(store.state.message).toBeNull()
  })

  it('is no news when there is none', () => {
    told([])
    expect(soon()).toBeNull()
  })

  it.each([{ prompted: false }, { licenceDecided: false }])('waits for the start to finish: %o', (missing) => {
    Object.assign(store, missing)
    told()
    expect(soon()).toBeNull()
    Object.assign(store, { prompted: true, licenceDecided: true })
    store.tellSkill()
    expect(soon()).toBe(TEXT)
  })

  it('waits for an open dialog', () => {
    store.openDialog({ kind: 'about', title: 'About' })
    told()
    expect(soon()).toBeNull()
    store.openDialog(null)
    expect(soon()).toBe(TEXT)
  })

  it('waits for another message, instead of replacing it', () => {
    store.flash('keys.ps1: a problem')
    told()
    expect(soon()).toBe('keys.ps1: a problem')
    vi.advanceTimersByTime(5000)
    expect(soon()).toBe(TEXT)
  })
})
