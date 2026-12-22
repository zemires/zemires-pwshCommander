// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { mergeConfig } from '@shared/config'
import { ACTION_ICONS, TOOLBAR_ICONS, isAiIcon, tidyToolbar, toolbarIcon, toolbarIconError, toolbarTip } from './toolbar'

describe('toolbar', () => {
  it('maps every action icon to a known icon', () => {
    for (const [action, name] of Object.entries(ACTION_ICONS)) expect(TOOLBAR_ICONS[name], action).toBeTruthy()
  })

  it('marks the agent and explain buttons (and prompts) as AI', () => {
    expect(isAiIcon(toolbarIcon({ title: 'Agent', action: 'toggleAgent' }))).toBe(true)
    expect(isAiIcon(toolbarIcon({ title: 'Explain…', action: 'explain' }))).toBe(true)
    expect(isAiIcon(toolbarIcon({ title: 'Ask', prompt: 'hi' }))).toBe(true)
    expect(isAiIcon(toolbarIcon({ title: 'Back', action: 'back' }))).toBe(false)
    expect(isAiIcon({ glyph: '✨' })).toBe(false)
  })

  it('picks the -Icon, else the action icon, else a generic one', () => {
    expect(toolbarIcon({ title: 'Back', action: 'back' })).toEqual({ path: TOOLBAR_ICONS.back })
    expect(toolbarIcon({ title: 'X', action: 'back', icon: 'Star' })).toEqual({ path: TOOLBAR_ICONS.star })
    expect(toolbarIcon({ title: 'X', action: 'back', icon: '🚀' })).toEqual({ glyph: '🚀' })
    expect(toolbarIcon({ title: 'X', script: 'gci' })).toEqual({ path: TOOLBAR_ICONS.code })
    expect(toolbarIcon({ title: 'X', prompt: 'hi' })).toEqual({ path: TOOLBAR_ICONS.agent })
    expect(toolbarIcon({ title: 'X', action: 'myCommand' })).toEqual({ path: TOOLBAR_ICONS.code })
    // An unknown name falls back (and is reported by toolbarIconError).
    expect(toolbarIcon({ title: 'X', action: 'find', icon: 'banana' })).toEqual({ path: TOOLBAR_ICONS.find })
  })

  it('reports unknown icon names only', () => {
    expect(toolbarIconError({ title: 'X', icon: 'banana' })).toBe("unknown icon 'banana' (toolbar 'X')")
    expect(toolbarIconError({ title: 'X', icon: 'folderplus' })).toBeNull()
    expect(toolbarIconError({ title: 'X', icon: '★' })).toBeNull()
    expect(toolbarIconError({ title: 'X', icon: '' })).toBeNull()
    expect(toolbarIconError({ title: 'X' })).toBeNull()
  })

  it('builds the hover text from the action title, tooltip and key', () => {
    expect(toolbarTip({ title: 'Back' }, 'Back (previous folder)', 'Alt+Left')).toBe('Back (previous folder) (Alt+Left)')
    expect(toolbarTip({ title: 'Find files' }, 'Find files', undefined)).toBe('Find files')
    expect(toolbarTip({ title: 'Hash', tooltip: 'SHA-256 of the selection' }, undefined, undefined)).toBe('Hash · SHA-256 of the selection')
  })

  it('drops leading, trailing and doubled separators', () => {
    const s = { separator: true }
    const a = { title: 'A' }
    const b = { title: 'B' }
    expect(tidyToolbar([s, a, s, s, b, s])).toEqual([a, s, b])
    expect(tidyToolbar([s, s])).toEqual([])
  })

  it('keeps a valid toolbar style in config.json and refuses others', () => {
    expect(mergeConfig({}).toolbarStyle).toBe('icon')
    expect(mergeConfig({ toolbarStyle: 'text' }).toolbarStyle).toBe('text')
    expect(mergeConfig({ toolbarStyle: 'big' as never }).toolbarStyle).toBe('icon')
  })
})
