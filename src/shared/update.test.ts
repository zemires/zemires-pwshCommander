// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { shouldAskUpdate, updateText } from './update'

// The feed URL and its rules are Rust's (src-tauri/src/updater.rs resolve_feed, with its tests).
describe('automatic updates', () => {
  it('describes the state in one line', () => {
    expect(updateText({ status: 'ready', version: '0.2.0' })).toBe('Version 0.2.0 is ready: restart to install it.')
    expect(updateText({ status: 'downloading', version: '0.2.0', percent: 40 })).toBe('Downloading version 0.2.0… 40%')
    expect(updateText({ status: 'available', version: '0.2.0' })).toBe('Version 0.2.0 is available.')
  })

  it('asks about a new version unless it was skipped or deferred, except on a manual check', () => {
    const none = { manual: false, skipped: '', deferred: '' }
    expect(shouldAskUpdate('0.3.0', none)).toBe(true)
    expect(shouldAskUpdate('0.3.0', { ...none, skipped: '0.3.0' })).toBe(false)
    expect(shouldAskUpdate('0.3.1', { ...none, skipped: '0.3.0' })).toBe(true)
    expect(shouldAskUpdate('0.3.0', { ...none, deferred: '0.3.0' })).toBe(false)
    expect(shouldAskUpdate('0.3.0', { manual: true, skipped: '0.3.0', deferred: '0.3.0' })).toBe(true)
  })
})
