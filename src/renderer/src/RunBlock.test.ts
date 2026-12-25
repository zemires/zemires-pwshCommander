// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Markdown } from './AgentMarkdown'
import { RunContext, type RunTarget } from './RunBlock'
import { runFolder } from './lib/explain'
import { runCommands } from './lib/markdown'
import { inFolderCmd } from './lib/ps'
import { store } from './store'

const FENCE = '```run\n# Build it\npnpm build\n```'
const render = (text: string, target: RunTarget | null): string =>
  renderToStaticMarkup(createElement(RunContext.Provider, { value: target }, createElement(Markdown, { text })))

describe('run fences', () => {
  it('reads one command per line, with the comments above as its title', () => {
    expect(runCommands('# Build\r\n# all of it\r\npnpm build\n\n# lost\n\ndotnet test')).toEqual([
      { title: 'Build all of it', command: 'pnpm build' },
      { title: '', command: 'dotnet test' },
    ])
  })

  it('drops a command with control or invisible characters', () => {
    expect(runCommands('echo a\u001b[Ab\necho \u202eabc\necho\u200bx\necho a\u2028b\necho ok').map((c) => c.command)).toEqual(['echo ok'])
  })

  it('offers Run only where the context allows it, and runs nothing by itself', () => {
    const run = vi.fn()
    const html = render(FENCE, { dir: 'C:\\repo', run })
    expect(html).toContain('aria-label="Run pnpm build"')
    expect(html).toContain('Build it')
    expect(run).not.toHaveBeenCalled()
    const plain = render(FENCE, null)
    expect(plain).not.toContain('Run pnpm build')
    expect(plain).toContain('pnpm build')
    expect(render('```powershell\npnpm build\n```', { dir: 'C:\\repo', run })).not.toContain('Run pnpm build')
  })

  it('runs in the explained folder, only on disk', () => {
    const d = { path: 'C:\\repo', kind: 'folder' as const, describer: 'repository', version: '1', stamp: '', provider: 'FileSystem', facts: { summary: '', rows: [] } }
    expect(runFolder(d)).toBe('C:\\repo')
    expect(runFolder({ ...d, kind: 'file', path: 'C:\\repo\\a.sln' })).toBe('C:\\repo')
    expect(runFolder({ ...d, provider: 'Archive' })).toBeNull()
    expect(inFolderCmd('pnpm build', "C:\\it's", false)).toBe("Set-Location -LiteralPath 'C:\\it''s'; pnpm build")
    expect(inFolderCmd('pnpm build', 'C:\\repo', true)).toBe('pnpm build')
  })
})

describe('explainRunCommand', () => {
  afterEach(() => {
    store.set({ dialog: null, ready: false })
    vi.restoreAllMocks()
  })

  it('closes the dialog and runs the command in the current terminal', () => {
    const run = vi.spyOn(store, 'run').mockResolvedValue(true)
    store.set({ ready: true, dialog: { kind: 'explain', title: 'C:\\repo', items: [] } })
    store.shellLocation = 'c:\\repo'
    store.explainRunCommand('pnpm build', 'C:\\repo')
    expect(store.state.dialog).toBeNull()
    expect(run).toHaveBeenCalledWith('pnpm build', { terminal: true })
    store.explainRunCommand('pnpm build', 'C:\\other')
    expect(run).toHaveBeenLastCalledWith("Set-Location -LiteralPath 'C:\\other'; pnpm build", { terminal: true })
  })
})
