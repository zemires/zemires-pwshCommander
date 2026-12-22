// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { READ_TOOLS } from '@shared/agentTools'
import type { FileHead, Listing } from '@shared/protocol'
import { capsFrom, formatDirSize, formatFileHead, formatFind, formatLastError, formatListing, parseToolArgs, resolveToolPath } from './agentTools'

const at = (h: number, min = 0): number => new Date(2026, 11, 13, h, min).getTime()

describe('READ_TOOLS', () => {
  it('are read-only object schemas with unique names', () => {
    const names = READ_TOOLS.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toEqual(['get_context', 'list_dir', 'read_file', 'find_items', 'dir_size', 'read_terminal', 'get_last_error', 'get_help'])
    for (const t of READ_TOOLS) {
      expect(t.changes).toBe(false)
      expect(t.parameters).toMatchObject({ type: 'object' })
    }
  })
})

describe('parseToolArgs', () => {
  it('applies defaults and clamps limits', () => {
    expect(parseToolArgs('list_dir', '{"path":"C:\\\\x"}')).toEqual({ name: 'list_dir', path: 'C:\\x', max: 200 })
    expect(parseToolArgs('list_dir', '{"path":"C:\\\\x","max":100000}')).toMatchObject({ max: 500 })
    expect(parseToolArgs('list_dir', '{"path":"C:\\\\x","max":-3}')).toMatchObject({ max: 1 })
    expect(parseToolArgs('read_file', '{"path":"a.txt"}')).toEqual({ name: 'read_file', path: 'a.txt', maxBytes: 20000 })
    expect(parseToolArgs('read_file', '{"path":"a.txt","maxBytes":10000000}')).toMatchObject({ maxBytes: 100000 })
    expect(parseToolArgs('read_terminal', '')).toEqual({ name: 'read_terminal', lines: 100 })
    expect(parseToolArgs('read_terminal', '{"lines":5000}')).toMatchObject({ lines: 400 })
    expect(parseToolArgs('read_terminal', '{"lines":"many"}')).toMatchObject({ lines: 100 })
  })

  it('maps find_items to the find op, with defaults', () => {
    expect(parseToolArgs('find_items', '{"paths":["C:\\\\src"],"names":["*.log"],"text":"xyz","max":5000,"depth":2}')).toEqual({
      name: 'find_items',
      args: { paths: ['C:\\src'], names: ['*.log'], text: 'xyz', depth: 2, max: 1000 },
    })
    expect(parseToolArgs('find_items', '{"text":"a","wholeWord":true,"archives":"yes"}')).toEqual({
      name: 'find_items',
      args: { paths: [], text: 'a', wholeWord: true, max: 200 },
    })
  })

  it('rejects bad arguments with a message for the model', () => {
    expect(() => parseToolArgs('list_dir', '{}')).toThrow('path is required')
    expect(() => parseToolArgs('list_dir', '{"path":"  "}')).toThrow('path is required')
    expect(() => parseToolArgs('list_dir', '{"path":3}')).toThrow('path is required')
    expect(() => parseToolArgs('get_help', '{}')).toThrow('command is required')
    expect(() => parseToolArgs('find_items', '{"paths":"C:\\\\x"}')).toThrow('paths must be an array of strings')
    expect(() => parseToolArgs('list_dir', '{path:')).toThrow('Arguments are not valid JSON')
    expect(() => parseToolArgs('list_dir', '[1]')).toThrow('Arguments must be a JSON object')
    expect(() => parseToolArgs('rm_rf', '{}')).toThrow('Unknown tool: rm_rf')
  })

  it('takes tools without arguments', () => {
    expect(parseToolArgs('get_context', '')).toEqual({ name: 'get_context' })
    expect(parseToolArgs('get_last_error', '{}')).toEqual({ name: 'get_last_error' })
    expect(parseToolArgs('get_help', '{"command":"Get-ChildItem"}')).toEqual({ name: 'get_help', command: 'Get-ChildItem' })
    expect(parseToolArgs('dir_size', '{"path":"C:\\\\x"}')).toEqual({ name: 'dir_size', path: 'C:\\x' })
  })
})

describe('formatListing', () => {
  const l: Listing = {
    path: 'C:\\x',
    provider: 'FileSystem',
    parent: 'C:\\',
    errors: 0,
    items: [
      { n: 'b.txt', d: false, s: 12, m: at(10), a: 'a' },
      { n: 'sub', d: true, s: -1, m: at(9, 5), a: '' },
      { n: 'a.txt', d: false, s: 2048, m: 0, a: 'rh' },
    ],
  }

  it('lists folders first, then files, with size and time', () => {
    expect(formatListing(l, 200)).toBe(
      ['C:\\x [FileSystem]: 1 folder, 2 files', 'd  sub  2026-12-13 09:05', 'f  a.txt  2048 B  [rh]', 'f  b.txt  12 B  2026-12-13 10:00'].join('\n'),
    )
  })

  it('says how many more there are, and unreadable items', () => {
    const text = formatListing({ ...l, errors: 2 }, 1)
    expect(text.split('\n')).toEqual(['C:\\x [FileSystem]: 1 folder, 2 files (2 items could not be read)', 'd  sub  2026-12-13 09:05', '… and 2 more'])
  })

  it('names an empty folder', () => {
    expect(formatListing({ ...l, items: [] }, 10)).toBe('C:\\x [FileSystem]: empty')
  })
})

describe('formatFileHead', () => {
  const h: FileHead = { path: 'C:\\a.txt', size: 5, truncated: false, binary: false, text: 'hello' }
  it('gives the text with its size', () => {
    expect(formatFileHead(h)).toBe('C:\\a.txt (5 bytes)\n\nhello')
  })
  it('says when it was cut', () => {
    expect(formatFileHead({ ...h, size: 50000, truncated: true })).toBe('C:\\a.txt (50000 bytes, only the beginning is shown)\n\nhello')
  })
  it('does not show binary files', () => {
    expect(formatFileHead({ ...h, binary: true, text: null, size: 900 })).toBe('C:\\a.txt is a binary file (900 bytes).')
  })
})

describe('formatFind', () => {
  it('lists hits and says when there are more', () => {
    const r = {
      items: [
        { p: 'C:\\x\\sub', d: true, s: -1, m: 0 },
        { p: 'C:\\x\\a.log', d: false, s: 7, m: at(10) },
      ],
      more: true,
    }
    expect(formatFind(r)).toBe(
      ['2 items (more exist: narrow the search or raise max)', 'd  C:\\x\\sub', 'f  C:\\x\\a.log  7 B  2026-12-13 10:00'].join('\n'),
    )
  })
  it('says when nothing was found', () => {
    expect(formatFind({ items: [], more: false })).toBe('No items found.')
  })
})

describe('formatLastError', () => {
  it('gives the fields that are set', () => {
    expect(
      formatLastError({
        message: "Cannot find path 'C:\\nope'.",
        type: 'System.Management.Automation.ItemNotFoundException',
        category: 'ObjectNotFound',
        id: 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand',
        line: 'Get-Item C:\\nope',
        position: 'At line:1 char:1',
        stack: '',
      }),
    ).toBe(
      [
        'Command: Get-Item C:\\nope',
        "Error: Cannot find path 'C:\\nope'.",
        'Error id: PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand',
        'Category: ObjectNotFound',
        'Exception: System.Management.Automation.ItemNotFoundException',
        'Position:\nAt line:1 char:1',
      ].join('\n'),
    )
  })
  it('says when the last command did not fail', () => {
    expect(formatLastError(null)).toBe('The last command in the terminal did not fail.')
    expect(formatLastError(undefined)).toBe('The last command in the terminal did not fail.')
  })
})

describe('resolveToolPath', () => {
  it('keeps absolute and provider paths, and joins relative ones to the panel folder', () => {
    expect(resolveToolPath('C:\\x\\a.txt', 'D:\\y')).toBe('C:\\x\\a.txt')
    expect(resolveToolPath('c:/x', 'D:\\y')).toBe('c:/x')
    expect(resolveToolPath('\\\\srv\\share\\a', 'D:\\y')).toBe('\\\\srv\\share\\a')
    expect(resolveToolPath('HKCU:\\Software', 'D:\\y')).toBe('HKCU:\\Software')
    expect(resolveToolPath('Network:\\', 'D:\\y')).toBe('Network:\\')
    expect(resolveToolPath('sub\\a.txt', 'D:\\y')).toBe('D:\\y\\sub\\a.txt')
    expect(resolveToolPath('.\\a.txt', 'D:\\')).toBe('D:\\.\\a.txt')
    expect(resolveToolPath('.', 'D:\\y')).toBe('D:\\y')
    expect(resolveToolPath('a.txt', '')).toBe('a.txt')
  })
})

describe('formatDirSize', () => {
  it('gives bytes, files and folders', () => {
    expect(formatDirSize('C:\\x', { size: 2048, files: 3, dirs: 1 })).toBe('C:\\x: 2048 bytes (2 KB) in 3 files and 1 folder')
  })
})

describe('capsFrom', () => {
  it('lists keys.ps1 commands and the UI actions', () => {
    const caps = capsFrom(
      'Copy-PcItem [-Path] <string[]>',
      [
        { name: 'zip', title: 'Zip selection', script: 'x' },
        { name: 'hash', script: 'y' },
      ],
      { copy: 'Copy', view: 'View' },
    )
    expect(caps).toEqual({
      cmdlets: 'Copy-PcItem [-Path] <string[]>',
      commands: 'zip — Zip selection\nhash',
      actions: 'copy — Copy\nview — View',
      plugins: '',
    })
    expect(capsFrom('', [], {}).commands).toBe('(none)')
  })

  it("adds loaded plugins' agent.md under their names, headings moved below, code fences left alone (API 1.15)", () => {
    const plugins = [
      { name: 'Media', status: 'ok' as const, agent: '# Media\nUse `Convert-MediaItem`.\n## Rules\n```powershell\n# a comment\n```\n' },
      { name: 'Off', status: 'disabled' as const, agent: 'not loaded' },
      { name: 'None', status: 'ok' as const, agent: null },
      { name: 'Blank', status: 'ok' as const, agent: '  ' },
    ]
    expect(capsFrom('', [], {}, plugins).plugins).toBe(
      '#### Media (plugin)\n\n##### Media\nUse `Convert-MediaItem`.\n###### Rules\n```powershell\n# a comment\n```',
    )
    expect(capsFrom('', [], {}).plugins).toBe('')
  })
  it('leaves out Add-PcPrompt prompts: they are for the user, not commands the agent can name', () => {
    expect(capsFrom('', [{ name: 'Explain-Folder', prompt: 'What is here?' }, { name: 'zip', script: 'x' }], {}).commands).toBe('zip')
  })
})