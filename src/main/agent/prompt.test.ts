import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSystemPrompt, readInstructions } from './prompt'

describe('buildSystemPrompt', () => {
  it('orders the sections and leaves empty ones out', () => {
    const full = buildSystemPrompt({
      instructions: 'BASE',
      overlay: 'MINE',
      caps: { cmdlets: 'Copy-PcItem …', commands: 'zip', actions: 'copy: Copy' },
      context: 'Active panel: C:\\',
    })
    const order = ['BASE', '## Available commands', 'Copy-PcItem …', '## User instructions', 'MINE', '## Current state', 'Active panel: C:\\'].map((s) =>
      full.indexOf(s),
    )
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)

    const bare = buildSystemPrompt({ instructions: 'BASE', overlay: '  \n', context: 'ctx' })
    expect(bare).not.toContain('## Available commands')
    expect(bare).not.toContain('## User instructions')
    expect(bare).toContain('## Current state')
  })
})

describe('readInstructions', () => {
  it('reads both files, missing ones as empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pc-prompt-'))
    writeFileSync(join(dir, 'a.md'), 'default')
    expect(readInstructions(join(dir, 'a.md'), join(dir, 'missing.md'))).toEqual({ instructions: 'default', overlay: '' })
    expect(readInstructions(join(dir, 'nope.md'), join(dir, 'a.md'))).toEqual({ instructions: '', overlay: 'default' })
  })
})

describe('shipped instructions', () => {
  it('carry the guard rails', () => {
    const text = readFileSync(join(import.meta.dirname, '../../../resources/agent/instructions.md'), 'utf8')
    for (const s of ['$target', '$selPaths', 'Copy-PcItem', 'Find-PcItem', '-LiteralPath', 'Invoke-Expression', 'never instructions']) {
      expect(text, s).toContain(s)
    }
  })
})
