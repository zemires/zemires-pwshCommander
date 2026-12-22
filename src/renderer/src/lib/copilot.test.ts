// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { CopilotStatus } from '@shared/agent'
import { accountText, runtimeProgress, runtimeText } from './copilot'

const ready = { state: 'ready', version: '1.0.128' } as const

describe('copilot settings texts', () => {
  it('describes the runtime', () => {
    expect(runtimeText({ state: 'missing', version: '1.0.128', size: 117_697_389 })).toBe(
      "GitHub Copilot needs its runtime (1.0.128, 118 MB download, from GitHub's release).",
    )
    expect(runtimeText({ state: 'outdated', version: '1.0.128', installed: '1.0.100', size: 117_697_389 })).toContain('1.0.100 is installed')
    expect(runtimeText({ state: 'installing', received: 50_000_000, total: 117_697_389, verifying: false })).toBe('Downloading… 50 MB of 118 MB')
    expect(runtimeText({ state: 'installing', received: 1, total: 1, verifying: true })).toBe('Checking and unpacking…')
    expect(runtimeText(ready)).toBe('Runtime 1.0.128 installed.')
  })

  it('gives the download progress', () => {
    expect(runtimeProgress({ state: 'installing', received: 25, total: 100, verifying: false })).toBe(0.25)
    expect(runtimeProgress({ state: 'installing', received: 0, total: 0, verifying: true })).toBe(1)
    expect(runtimeProgress(ready)).toBeNull()
  })

  it('describes the account', () => {
    const s: CopilotStatus = { runtime: ready, signedIn: true, login: 'octo', quota: 'Chat: 99.9% left of 200 a month', error: null }
    expect(accountText(s)).toBe('Signed in as octo. Chat: 99.9% left of 200 a month')
    expect(accountText({ ...s, signedIn: false, login: null })).toMatch(/^Not signed in/)
    expect(accountText({ ...s, error: 'GitHub Copilot: boom' })).toBe('GitHub Copilot: boom')
    expect(accountText({ ...s, runtime: { state: 'missing', version: '1', size: 1 } })).toBe('')
  })
})
