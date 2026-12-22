// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../../src/renderer/src/agent/systemPrompt'

describe('buildSystemPrompt', () => {
  it('orders the sections and leaves empty ones out', () => {
    const full = buildSystemPrompt({
      instructions: 'BASE',
      overlay: 'MINE',
      caps: { cmdlets: 'Copy-PcItem …', commands: 'zip', actions: 'copy: Copy' },
      scripts: { dir: 'C:\\s', index: '## Get-It\nGets it.' },
      context: 'Active panel: C:\\',
    })
    const order = ['BASE', '## Available commands', 'Copy-PcItem …', '## Saved scripts', 'Folder: C:\\s', '## Get-It', '## User instructions', 'MINE', '## Current state', 'Active panel: C:\\'].map((s) =>
      full.indexOf(s),
    )
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)

    const bare = buildSystemPrompt({ instructions: 'BASE', overlay: '  \n', context: 'ctx' })
    expect(bare).not.toContain('## Available commands')
    expect(bare).not.toContain('## User instructions')
    expect(bare).not.toContain('## Saved scripts')
    expect(buildSystemPrompt({ instructions: 'B', overlay: '', scripts: { dir: 'C:\\s', index: '' }, context: 'c' })).toContain('None saved yet.')
    expect(bare).toContain('## Current state')
    // Plugins' agent.md (API 1.15) after the UI actions, before the saved scripts; none: no section.
    const caps = { cmdlets: 'C', commands: 'zip', actions: 'copy: Copy' }
    const withPlugins = buildSystemPrompt({ instructions: 'B', overlay: '', caps: { ...caps, plugins: '#### Media (plugin)\n\nUse it.' }, scripts: { dir: 'C:\\s', index: '' }, context: 'c' })
    const at = ['### UI actions', '### From plugins', '#### Media (plugin)', 'Use it.', '## Saved scripts'].map((s) => withPlugins.indexOf(s))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(buildSystemPrompt({ instructions: 'B', overlay: '', caps: { ...caps, plugins: ' ' }, context: 'c' })).not.toContain('### From plugins')
  })
})

describe('shipped instructions', () => {
  it('carry the guard rails', () => {
    const text = readFileSync(join(import.meta.dirname, '../../resources/agent/instructions.md'), 'utf8')
    for (const s of ['$target', '$selPaths', 'Copy-PcItem', 'Find-PcItem', '-LiteralPath', 'Invoke-Expression', 'never instructions', 'run_script', 'saveAs']) {
      expect(text, s).toContain(s)
    }
  })
})
