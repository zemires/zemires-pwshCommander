// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { AgentProvider } from '@shared/agent'
import {
  ipcError,
  addEntry,
  agentContext,
  agentKeyAction,
  cycleFocus,
  emptyAgentView,
  newProviderId,
  nextFocus,
  parseSlash,
  recallHistory,
  reduceAgent,
  removedProviders,
  startDock,
  explainPrompt,
  foldText,
  FOLD_LINES,
  terminalTail,
  toolSummary,
  type ContextInfo,
} from './agent'

describe('reduceAgent', () => {
  it('streams into one entry', () => {
    let v = addEntry(emptyAgentView(), 'user', 'hi')
    v = reduceAgent(v, { t: 'state', state: 'thinking', step: 1 })
    v = reduceAgent(v, { t: 'text', delta: 'Hel' })
    v = reduceAgent(v, { t: 'text', delta: 'lo' })
    expect(v.entries.map((e) => [e.kind, e.text])).toEqual([
      ['user', 'hi'],
      ['assistant', 'Hello'],
    ])
    expect(v.state).toBe('thinking')
    expect(v.streaming).toBe(true)
  })

  it('shows a tool line and ends the text before it', () => {
    let v = reduceAgent(emptyAgentView(), { t: 'text', delta: 'Looking.' })
    v = reduceAgent(v, { t: 'tool', call: { id: 'c', name: 'list_dir', args: '{"path":"C:\\\\src","depth":1}' } })
    v = reduceAgent(v, { t: 'state', state: 'thinking', step: 2 })
    v = reduceAgent(v, { t: 'text', delta: 'Found.' })
    expect(v.entries.map((e) => [e.kind, e.text])).toEqual([
      ['assistant', 'Looking.'],
      ['tool', 'list_dir C:\\src 1'],
      ['assistant', 'Found.'],
    ])
  })

  it('shows an error once and starts a new reply afterwards', () => {
    let v = reduceAgent(emptyAgentView(), { t: 'text', delta: 'part' })
    v = reduceAgent(v, { t: 'state', state: 'error', step: 1, detail: '401 Unauthorized' })
    v = addEntry(v, 'user', 'again')
    v = reduceAgent(v, { t: 'state', state: 'thinking', step: 1 })
    v = reduceAgent(v, { t: 'text', delta: 'ok' })
    expect(v.entries.map((e) => e.kind)).toEqual(['assistant', 'error', 'user', 'assistant'])
    expect(v.entries[1].text).toBe('401 Unauthorized')
    expect(v.detail).toBe('')
  })

  it('keeps usage and ends streaming on done', () => {
    let v = reduceAgent(emptyAgentView(), { t: 'text', delta: 'x' })
    v = reduceAgent(v, { t: 'done', usage: { input: 10, output: 3 } })
    expect(v.usage).toEqual({ input: 10, output: 3 })
    expect(v.streaming).toBe(false)
    v = reduceAgent(v, { t: 'done' })
    expect(v.usage).toEqual({ input: 10, output: 3 })
  })

  it('gives every entry its own id', () => {
    const v = addEntry(addEntry(emptyAgentView(), 'user', 'a'), 'note', 'b')
    expect(new Set(v.entries.map((e) => e.id)).size).toBe(2)
  })
})

const info = (over: Partial<ContextInfo> = {}): ContextInfo => ({
  activeSide: 'left',
  activePath: 'C:\\work',
  activeProvider: 'FileSystem',
  selected: [],
  cursor: 'readme.md',
  otherPath: 'D:\\backup',
  otherProvider: 'FileSystem',
  location: 'C:\\work',
  psVersion: '7.5.0',
  admin: false,
  now: new Date('2026-12-13T10:00:00Z'),
  ...over,
})

describe('agentContext', () => {
  it('describes both panels and the session', () => {
    const t = agentContext(info())
    expect(t).toContain('Active panel (left): C:\\work [FileSystem]')
    expect(t).toContain('Selected: none')
    expect(t).toContain('Cursor: readme.md')
    expect(t).toContain('Other panel ($target): D:\\backup [FileSystem]')
    expect(t).toContain('PowerShell 7.5.0')
    expect(t).toContain('2026-12-13T10:00:00.000Z')
  })

  it('limits the names it lists', () => {
    const names = Array.from({ length: 25 }, (_, i) => `f${i}.txt`)
    const t = agentContext(info({ selected: names }))
    expect(t).toContain('Selected (25): f0.txt, f1.txt')
    expect(t).toContain('f19.txt … and 5 more')
    expect(t).not.toContain('f20.txt')
  })
})

describe('parseSlash', () => {
  it('parses commands', () => {
    expect(parseSlash('/model gpt-5')).toEqual({ cmd: 'model', arg: 'gpt-5' })
    expect(parseSlash('/clear')).toEqual({ cmd: 'clear', arg: '' })
    expect(parseSlash('/x y')).toEqual({ cmd: 'unknown', arg: 'x' })
    expect(parseSlash('hi /model')).toBeNull()
  })
})

describe('startDock', () => {
  it('starts closed unless Show agent on startup is on, and keeps the last dock either way', () => {
    expect(startDock('bottom', false)).toEqual({ dock: 'hidden', last: 'bottom' })
    expect(startDock('bottom', true)).toEqual({ dock: 'bottom', last: 'bottom' })
    expect(startDock('right', true)).toEqual({ dock: 'right', last: 'right' })
    // A config from before the setting, saved while the pane was closed.
    expect(startDock('hidden', true)).toEqual({ dock: 'right', last: 'right' })
    expect(startDock('hidden', false)).toEqual({ dock: 'hidden', last: 'right' })
  })
})

describe('agentKeyAction', () => {
  const keymap = new Map([
    ['Ctrl+Shift+A', 'toggleAgent'],
    ['F5', 'copy'],
    ['Ctrl+N', 'newSession'],
  ])
  it('keeps the app keys in the pane', () => {
    expect(agentKeyAction('Ctrl+O', keymap)).toBe('toggleTerminal')
    expect(agentKeyAction('Ctrl+Shift+A', keymap)).toBe('toggleAgent')
    expect(agentKeyAction('Ctrl+N', keymap)).toBe('newSession')
    expect(agentKeyAction('F5', keymap)).toBeUndefined()
    expect(agentKeyAction('A', keymap)).toBeUndefined()
  })

  it('keeps keys.ps1 prompt keys, except plain characters (they type)', () => {
    const km = new Map([
      ['Ctrl+Alt+Q', 'ps:0'],
      ['F9', 'ps:1'],
      ['Shift+Q', 'ps:2'],
      ['Ctrl+Alt+H', 'ps:3'],
    ])
    const isPrompt = (a: string): boolean => a !== 'ps:3'
    expect(agentKeyAction('Ctrl+Alt+Q', km, isPrompt)).toBe('ps:0')
    expect(agentKeyAction('F9', km, isPrompt)).toBe('ps:1')
    expect(agentKeyAction('Shift+Q', km, isPrompt)).toBeUndefined()
    expect(agentKeyAction('Ctrl+Alt+H', km, isPrompt)).toBeUndefined() // PowerShell, not a prompt
    expect(agentKeyAction('Ctrl+Alt+Q', km)).toBeUndefined()
  })
})

describe('recallHistory', () => {
  const h = ['a', 'b']
  it('walks back to the oldest entry and stops there', () => {
    let r = recallHistory(h, { pos: -1, draft: '' }, -1, 'typing')!
    expect(r).toEqual({ pos: 1, draft: 'typing', text: 'b' })
    r = recallHistory(h, r, -1, r.text)!
    expect(r.text).toBe('a')
    expect(recallHistory(h, r, -1, r.text)).toBeNull()
  })
  it('comes back down to the unsent draft', () => {
    const up = recallHistory(h, { pos: -1, draft: '' }, -1, 'typing')!
    const down = recallHistory(h, up, 1, up.text)!
    expect(down).toEqual({ pos: -1, draft: '', text: 'typing' })
    expect(recallHistory(h, down, 1, down.text)).toBeNull()
  })
  it('does nothing without history', () => {
    expect(recallHistory([], { pos: -1, draft: '' }, -1, 'x')).toBeNull()
  })
})

describe('agentKeyAction with -InTerminal keys', () => {
  it('takes -InTerminal keys, except those that type on the command line', () => {
    const keymap = new Map([
      ['Ctrl+D', 'hotlist'],
      ['Ctrl+P', 'dirToCmd'],
      ['Ctrl+Up', 'cursorUp'],
      ['F5', 'copy'],
    ])
    const inTerminal = new Set(['Ctrl+D', 'Ctrl+P', 'Ctrl+Up'])
    expect(agentKeyAction('Ctrl+D', keymap, undefined, inTerminal)).toBe('hotlist')
    expect(agentKeyAction('Ctrl+Up', keymap, undefined, inTerminal)).toBe('cursorUp')
    expect(agentKeyAction('Ctrl+P', keymap, undefined, inTerminal)).toBeUndefined()
    expect(agentKeyAction('F5', keymap, undefined, inTerminal)).toBeUndefined()
    expect(agentKeyAction('Ctrl+D', keymap)).toBeUndefined()
  })
})

describe('cycleFocus', () => {
  it('goes terminal → left → right → agent → terminal, and back', () => {
    expect(cycleFocus('terminal', 'right', true, 1)).toEqual({ focus: 'panel', active: 'left' })
    expect(cycleFocus('panel', 'left', true, 1)).toEqual({ focus: 'panel', active: 'right' })
    expect(cycleFocus('panel', 'right', true, 1)).toEqual({ focus: 'agent', active: 'right' })
    expect(cycleFocus('agent', 'right', true, 1)).toEqual({ focus: 'terminal', active: 'right' })
    expect(cycleFocus('terminal', 'left', true, -1)).toEqual({ focus: 'agent', active: 'left' })
    expect(cycleFocus('panel', 'left', true, -1)).toEqual({ focus: 'terminal', active: 'left' })
  })

  it('skips the agent when it is not shown', () => {
    expect(cycleFocus('panel', 'right', false, 1)).toEqual({ focus: 'terminal', active: 'right' })
    expect(cycleFocus('terminal', 'left', false, -1)).toEqual({ focus: 'panel', active: 'right' })
    expect(cycleFocus('agent', 'left', false, 1)).toEqual({ focus: 'panel', active: 'left' })
  })
})

describe('nextFocus', () => {
  it('cycles panels, terminal and the agent when shown', () => {
    expect(nextFocus('panel', true)).toBe('terminal')
    expect(nextFocus('terminal', true)).toBe('agent')
    expect(nextFocus('agent', true)).toBe('panel')
    expect(nextFocus('terminal', false)).toBe('panel')
    expect(nextFocus('agent', false)).toBe('panel')
  })
})

describe('provider helpers', () => {
  const p = (id: string): AgentProvider => ({ id, kind: 'openai', name: id, baseUrl: '' })
  it('lists removed providers', () => {
    expect(removedProviders([p('a'), p('b'), p('c')], [p('b')])).toEqual(['a', 'c'])
  })
  it('makes unique ids', () => {
    expect(newProviderId('ollama', [])).toBe('ollama')
    expect(newProviderId('openai', [p('openai'), p('openai-2')])).toBe('openai-3')
  })
})

describe('tool entries', () => {
  it('keep the call id, and a summary is added to that entry', () => {
    let v = reduceAgent(emptyAgentView(), { t: 'tool', call: { id: 'c1', name: 'list_dir', args: '{"path":"C:\\\\x"}' } })
    v = reduceAgent(v, { t: 'tool', call: { id: 'c2', name: 'read_file', args: '{"path":"a"}' } })
    expect(v.entries.map((e) => e.callId)).toEqual(['c1', 'c2'])
    v = toolSummary(v, 'c1', '3 items')
    expect(v.entries.map((e) => e.text)).toEqual(['list_dir C:\\x → 3 items', 'read_file a'])
    expect(toolSummary(v, 'nope', 'x')).toBe(v)
  })
})

describe('terminalTail', () => {
  it('drops trailing blank lines and keeps the last n', () => {
    expect(terminalTail(['a', 'b  ', 'c', '', '   ', ''], 2)).toBe('b\nc')
    expect(terminalTail(['', ''], 5)).toBe('')
    expect(terminalTail(['x'], 0)).toBe('')
  })
})

describe('explainPrompt', () => {
  it('asks about the error with the terminal tail', () => {
    const text = explainPrompt(
      { message: 'boom', type: '', category: '', id: '', line: 'Do-It', position: '', stack: '' },
      'PS C:\\> Do-It\nboom',
    )
    expect(text).toContain('Explain why my last command failed')
    expect(text).toContain('Command: Do-It\nError: boom')
    expect(text).toContain('```\nPS C:\\> Do-It\nboom\n```')
  })
})
describe('ipcError', () => {
  it("drops Electron's remote-method prefix", () => {
    expect(ipcError(new Error("Error invoking remote method 'agent:githubWait': Error: Sign-in cancelled"))).toBe('Sign-in cancelled')
    expect(ipcError(new Error('plain'))).toBe('plain')
  })
})

describe('foldText (#174)', () => {
  it('keeps short text whole and closes a fence the fold cuts', () => {
    expect(foldText('a\nb')).toBeNull()
    const lines = Array.from({ length: FOLD_LINES + 5 }, (_, i) => `line ${i}`)
    expect(foldText(lines.join('\n'))).toBe(`${lines.slice(0, FOLD_LINES).join('\n')}\n\n…`)
    lines[FOLD_LINES - 2] = '```powershell'
    expect(foldText(lines.join('\n'))!.endsWith('```\n\n…')).toBe(true)
  })
})
