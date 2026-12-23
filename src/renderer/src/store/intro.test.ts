// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isFirstStart, parseLastPaths } from '@shared/ipc'
import { store } from './index'

describe('the introduction at the first start', () => {
  const run = vi.fn(() => Promise.resolve(true))

  beforeEach(() => {
    vi.useFakeTimers()
    run.mockClear()
    store.run = run
    Object.assign(store, { introDue: true, prompted: true, licenceDecided: true, lastPaths: null, licenceAsk: null })
    store.set({ dialog: null })
  })
  afterEach(() => vi.useRealTimers())

  const start = (): void => {
    store.startIntro()
    vi.runAllTimers()
  }

  it('is due only while session.json holds no folders', () => {
    expect(isFirstStart(parseLastPaths(null))).toBe(true)
    expect(isFirstStart(parseLastPaths({ left: 'C:\\', right: 'D:\\' }))).toBe(false)
  })

  it('is typed once, with the keyboard in the terminal', () => {
    start()
    start()
    expect(run.mock.calls).toEqual([['Show-PcIntro', { terminal: true }]])
  })

  it('does not come when it is not due', () => {
    store.introDue = false
    start()
    expect(run).not.toHaveBeenCalled()
  })

  it.each([{ prompted: false }, { licenceDecided: false }, { lastPaths: { left: '', right: '' } }])('waits: %o', (missing) => {
    Object.assign(store, missing)
    start()
    expect(run).not.toHaveBeenCalled()
    expect(store.introDue).toBe(true)
  })

  it('comes after the licence question, also when another dialog follows it at once', () => {
    store.openDialog({ kind: 'usage', title: 'Welcome', join: null })
    start()
    expect(run).not.toHaveBeenCalled()
    store.openDialog(null)
    store.openDialog({ kind: 'about', title: 'About' })
    vi.runAllTimers()
    expect(run).not.toHaveBeenCalled()
    store.openDialog(null)
    vi.runAllTimers()
    expect(run).toHaveBeenCalledTimes(1)
  })
})
