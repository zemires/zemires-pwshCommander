// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { commandLabel, elapsed, idleTab, stripShown, stripText } from './busy'
import { newSessionInfo } from '../store/types'

describe('the running command', () => {
  it('is named by its text, cut when long', () => {
    expect(commandLabel('npm run dev')).toBe('npm run dev')
    expect(commandLabel('')).toBe('a command')
    expect(commandLabel('x'.repeat(50))).toBe('x'.repeat(39) + '…')
  })

  it('says how long it has been running', () => {
    expect(elapsed(4000)).toBe('4 s')
    expect(elapsed(59_999)).toBe('59 s')
    expect(elapsed(240_000)).toBe('4 min')
    expect(elapsed(3_900_000)).toBe('1 h 5 min')
    expect(elapsed(7_200_000)).toBe('2 h')
  })
})

describe('the running strip', () => {
  const running = (p = {}) => ({ ...newSessionInfo(1, 1), ready: true, busy: true, busySince: 1000, ...p })
  it('shows once a command has been running for five seconds', () => {
    expect(stripShown(running(), 5999)).toBe(false)
    expect(stripShown(running(), 6000)).toBe(true)
    expect(stripShown(running({ busy: false }), 60_000)).toBe(false)
  })

  it('stays away where something else shows the progress, and from full-screen programs', () => {
    expect(stripShown(running({ progress: [{}] }), 60_000)).toBe(false)
    expect(stripShown(running({ fullScreen: true }), 60_000)).toBe(false)
  })

  it('names no command between two that wait', () => {
    expect(stripText(running({ waiting: 1 }), 5000)).toBe('4 s')
    expect(stripText(running({ busy: false, busySince: 0, waiting: 1 }), 5000)).toBeNull()
  })

  it('shows at once while an action waits', () => {
    expect(stripShown(running({ waiting: 1 }), 1000)).toBe(true)
    expect(stripShown(running({ waiting: 1, fullScreen: true, progress: [{}] }), 1000)).toBe(true)
  })
})

describe('a tab that can take the action', () => {
  const tab = (id: number, p = {}) => ({ ...newSessionInfo(id, id), ready: true, ...p })
  it('is another one, at its prompt, with nothing waiting', () => {
    expect(idleTab([tab(1), tab(2, { busy: true }), tab(3, { ready: false }), tab(4, { waiting: 1 }), tab(5)], 1)?.id).toBe(5)
    expect(idleTab([tab(1)], 1)).toBeNull()
  })
})
