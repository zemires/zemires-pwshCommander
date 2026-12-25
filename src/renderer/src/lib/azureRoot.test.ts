// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { connectionFolder, isAzureRoot, removeConnectionQuestion } from './azureRoot'

const root = { provider: 'Azure', path: 'Az:\\' }

describe('azureRoot', () => {
  it('is the root of Az: only', () => {
    expect(isAzureRoot(root)).toBe(true)
    expect(isAzureRoot({ provider: 'Azure', path: 'Az:\\#backup' })).toBe(false)
    expect(isAzureRoot({ provider: 'S3', path: 'S3:\\' })).toBe(false)
  })

  it('asks about saved connections in their own words', () => {
    expect(removeConnectionQuestion(root, ['#backup'])).toBe('Remove the saved connection "#backup"? Nothing in Azure is deleted.')
    expect(removeConnectionQuestion(root, ['#a', '#b'])).toBe('Remove 2 saved connections? Nothing in Azure is deleted.')
  })

  it('names the folder of a new connection', () => {
    expect(connectionFolder(' backup ')).toBe('#backup')
    expect(connectionFolder('#backup')).toBe('#backup')
  })

  it('keeps the usual question for everything else', () => {
    expect(removeConnectionQuestion(root, ['#a', 'contoso.com'])).toBeNull()
    expect(removeConnectionQuestion({ provider: 'Azure', path: 'Az:\\#backup' }, ['#odd container'])).toBeNull()
    expect(removeConnectionQuestion({ provider: 'FileSystem', path: 'C:\\' }, ['#a'])).toBeNull()
  })
})
