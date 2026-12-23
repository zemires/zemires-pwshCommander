// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { configPatch } from './configPatch'

describe('configPatch', () => {
  it('keeps only known config settings of the right type', () => {
    expect(configPatch({ showHidden: true, unknown: 'x', hotlist: ['C:\\'] })).toEqual({ showHidden: true, hotlist: ['C:\\'] })
    expect(() => configPatch({ showHidden: 'yes' })).toThrow()
    expect(() => configPatch({ hotlist: [1] })).toThrow()
    expect(() => configPatch(null)).toThrow()
  })

  it('parses the agent settings instead of storing them raw', () => {
    expect(configPatch({ agent: { providers: 'x', maxSteps: 900 } }).agent).toMatchObject({ providers: [], maxSteps: 50 })
    expect(configPatch({ agentDock: 'bottom', agentSize: 0.5 })).toEqual({ agentDock: 'bottom', agentSize: 0.5 })
    expect(() => configPatch({ agentDock: 'left' })).toThrow()
    expect(() => configPatch({ agent: [] })).toThrow()
  })

  it('accepts only the known toolbar styles', () => {
    expect(configPatch({ toolbarStyle: 'iconText' })).toEqual({ toolbarStyle: 'iconText' })
    expect(() => configPatch({ toolbarStyle: 'big' })).toThrow()
  })

  it('accepts only the known app themes', () => {
    expect(configPatch({ appTheme: 'light' })).toEqual({ appTheme: 'light' })
    expect(() => configPatch({ appTheme: 'sepia' })).toThrow()
  })

  it('accepts only the known syntax themes', () => {
    expect(configPatch({ syntaxTheme: 'vs' })).toEqual({ syntaxTheme: 'vs' })
    expect(() => configPatch({ syntaxTheme: 'monokai' })).toThrow()
    expect(configPatch({ logLevel: 'debug' })).toEqual({ logLevel: 'debug' })
    expect(() => configPatch({ logLevel: 'loud' })).toThrow()
  })
})
