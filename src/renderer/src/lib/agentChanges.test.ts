// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { AGENT_TOOLS, CHANGE_TOOLS } from '@shared/agentTools'
import { emptyAgentView, reduceAgent } from './agent'
import { addCard, buildChange, formatRunResult, parseChangeArgs, riskTags, settleCard, type Card } from './agentChanges'

const id = (p: string): string => (/^[A-Za-z]:|^\\\\|^\w+:/.test(p) ? p : `D:\\work\\${p}`)

describe('tool lists', () => {
  it('mark the changing tools and offer all of them', () => {
    expect(CHANGE_TOOLS.map((t) => t.name)).toEqual(['run_command', 'copy_items', 'move_items', 'rename_items', 'delete_items', 'new_folder', 'save_script', 'run_script'])
    expect(CHANGE_TOOLS.every((t) => t.changes)).toBe(true)
    const names = AGENT_TOOLS.map((t) => t.name)
    expect(names).toContain('select_items')
    expect(names).toContain('navigate')
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('parseChangeArgs', () => {
  it('reads each tool', () => {
    expect(parseChangeArgs('run_command', { script: 'Get-Date', explanation: 'Show the date' })).toEqual({
      name: 'run_command',
      script: 'Get-Date',
      explanation: 'Show the date',
    })
    expect(parseChangeArgs('copy_items', { paths: ['a.txt'], destination: 'E:\\x' })).toEqual({
      name: 'copy_items',
      paths: ['a.txt'],
      destination: 'E:\\x',
      force: false,
    })
    expect(parseChangeArgs('delete_items', { paths: ['a'], permanent: true })).toEqual({ name: 'delete_items', paths: ['a'], permanent: true })
    expect(parseChangeArgs('rename_items', { items: [{ path: 'a.txt', newName: 'b.txt' }] })).toEqual({
      name: 'rename_items',
      items: [{ path: 'a.txt', newName: 'b.txt' }],
    })
    expect(parseChangeArgs('new_folder', { path: 'sub' })).toEqual({ name: 'new_folder', path: 'sub' })
  })

  it('rejects invisible and control characters, and normalizes line ends', () => {
    expect(() => parseChangeArgs('run_command', { script: 'Remove-Item x \u202E txt.exe' })).toThrow('invisible or control character U+202E')
    expect(() => parseChangeArgs('run_command', { script: 'Get-Date\u200B' })).toThrow('U+200B')
    expect(() => parseChangeArgs('run_command', { script: 'Get-Date\u001b[2J' })).toThrow('U+001B')
    expect(() => parseChangeArgs('copy_items', { paths: ['a\u2066.txt'], destination: 'x' })).toThrow('U+2066')
    expect(() => parseChangeArgs('rename_items', { items: [{ path: 'a', newName: 'b\u202Etxt' }] })).toThrow('U+202E')
    expect(parseChangeArgs('run_command', { script: 'Get-Date\r\nGet-Date\rGet-Date\tx', explanation: 'Show\u202E it' })).toEqual({
      name: 'run_command',
      script: 'Get-Date\nGet-Date\nGet-Date\tx',
      explanation: 'Show it',
    })
  })

  it('rejects bad arguments', () => {
    expect(() => parseChangeArgs('run_command', {})).toThrow('script is required')
    expect(() => parseChangeArgs('run_command', { script: 'x'.repeat(20_001) })).toThrow('longer than 20000')
    expect(() => parseChangeArgs('copy_items', { paths: [], destination: 'x' })).toThrow('paths must list at least one item')
    expect(() => parseChangeArgs('copy_items', { paths: ['a'] })).toThrow('destination is required')
    expect(() => parseChangeArgs('rename_items', { items: [{ path: 'a', newName: 'x\\y' }] })).toThrow("'x\\y' is not a valid name")
    expect(() => parseChangeArgs('rename_items', { items: [] })).toThrow('items must list')
    expect(() => parseChangeArgs('delete_items', { paths: 'a' })).toThrow('paths must be an array of strings')
  })
})

describe('buildChange', () => {
  it('copies and moves with the pwshCommander cmdlets, paths inline and quoted', () => {
    const c = buildChange({ name: 'copy_items', paths: ['a.txt', "it's ’x’.txt"], destination: 'E:\\dst', force: false }, id)
    expect(c.script).toBe("Copy-PcItem -LiteralPath 'D:\\work\\a.txt','D:\\work\\it''s ’’x’’.txt' -Destination 'E:\\dst'")
    expect(c.job).toBe("Start-PcJob Copy 'D:\\work\\a.txt','D:\\work\\it''s ’’x’’.txt' 'E:\\dst'")
    expect(c.title).toBe('Copy 2 items to E:\\dst')
    expect(c.check).toBe(false)
    const m = buildChange({ name: 'move_items', paths: ['a.txt'], destination: 'E:\\dst', force: true }, id)
    expect(m.script).toBe("Move-PcItem -LiteralPath 'D:\\work\\a.txt' -Destination 'E:\\dst' -Force")
    expect(m.title).toBe('Move a.txt to E:\\dst')
  })

  it('uses the archive cmdlets for zips and Copy-Item for other providers, without jobs', () => {
    const z = buildChange({ name: 'copy_items', paths: ['a.txt'], destination: 'E:\\b.zip\\sub', force: false }, id)
    expect(z.script).toBe("Copy-PcArchiveItem -LiteralPath 'D:\\work\\a.txt' -Destination 'E:\\b.zip\\sub'")
    expect(z.job).toBeNull()
    const r = buildChange({ name: 'copy_items', paths: ['HKCU:\\Software\\A'], destination: 'HKCU:\\Software\\B', force: false }, id)
    expect(r.script).toBe("Copy-Item -LiteralPath 'HKCU:\\Software\\A' -Destination 'HKCU:\\Software\\B' -Recurse")
    expect(r.job).toBeNull()
  })

  it('deletes to the Recycle Bin or permanently', () => {
    const d = buildChange({ name: 'delete_items', paths: ['a.txt'], permanent: false }, id)
    expect(d.script).toBe("Remove-ItemToRecycleBin -LiteralPath 'D:\\work\\a.txt'")
    expect(d.job).toBe("Start-PcJob Recycle 'D:\\work\\a.txt'")
    expect(d.title).toBe('Delete a.txt (to the Recycle Bin)')
    const p = buildChange({ name: 'delete_items', paths: ['a', 'b'], permanent: true }, id)
    expect(p.script).toBe("Remove-Item -LiteralPath 'D:\\work\\a','D:\\work\\b' -Recurse -Force")
    expect(p.job).toBe("Start-PcJob Delete 'D:\\work\\a','D:\\work\\b'")
    expect(p.title).toBe('Delete 2 items permanently')
    expect(buildChange({ name: 'delete_items', paths: ['E:\\b.zip\\x'], permanent: false }, id).script).toBe(
      "Remove-PcArchiveItem -LiteralPath 'E:\\b.zip\\x'",
    )
  })

  it('treats an archive itself as the file it is: Recycle Bin, plain rename and copy', () => {
    expect(buildChange({ name: 'delete_items', paths: ['E:\\b.zip', 'E:\\c.tar.gz'], permanent: false }, id).script).toBe(
      "Remove-ItemToRecycleBin -LiteralPath 'E:\\b.zip','E:\\c.tar.gz'",
    )
    expect(buildChange({ name: 'rename_items', items: [{ path: 'E:\\b.7z', newName: 'c.7z' }] }, id).script).toBe("Rename-Item -LiteralPath 'E:\\b.7z' -NewName 'c.7z'")
    expect(buildChange({ name: 'rename_items', items: [{ path: 'E:\\b.tar\\x', newName: 'y' }] }, id).script).toBe("Rename-PcArchiveItem -LiteralPath 'E:\\b.tar\\x' -NewName 'y'")
    expect(buildChange({ name: 'copy_items', paths: ['E:\\b.7z'], destination: 'F:\\d', force: false }, id).script).toBe("Copy-PcItem -LiteralPath 'E:\\b.7z' -Destination 'F:\\d'")
    expect(buildChange({ name: 'copy_items', paths: ['E:\\b.7z'], destination: 'F:\\d\\c.7z', force: false }, id).script).toBe("Copy-PcItem -LiteralPath 'E:\\b.7z' -Destination 'F:\\d\\c.7z'")
    expect(buildChange({ name: 'copy_items', paths: ['a.txt'], destination: 'F:\\c.tar.gz', force: false }, id).script).toMatch(/^Copy-PcArchiveItem/)
  })

  it('renames with a from → to table', () => {
    const c = buildChange(
      {
        name: 'rename_items',
        items: [
          { path: 'a.txt', newName: '001 a.txt' },
          { path: 'E:\\x\\b.txt', newName: "b'.txt" },
        ],
      },
      id,
    )
    expect(c.script).toBe("Rename-Item -LiteralPath 'D:\\work\\a.txt' -NewName '001 a.txt'\nRename-Item -LiteralPath 'E:\\x\\b.txt' -NewName 'b''.txt'")
    expect(c.rows).toEqual([
      ['a.txt', '001 a.txt'],
      ['b.txt', "b'.txt"],
    ])
    expect(c.title).toBe('Rename 2 items')
    expect(c.job).toBeNull()
  })

  it('creates folders, and passes commands through for checking', () => {
    expect(buildChange({ name: 'new_folder', path: 'new' }, id).script).toBe("New-Item -ItemType Directory -Path 'D:\\work\\new' | Out-Null")
    expect(buildChange({ name: 'new_folder', path: 'E:\\b.zip\\n' }, id).script).toBe("New-PcArchiveFolder -Path 'E:\\b.zip\\n'")
    const r = buildChange({ name: 'run_command', script: 'Get-Date', explanation: '' }, id)
    expect(r).toMatchObject({ script: 'Get-Date', title: 'Run a command', check: true, job: null })
    expect(buildChange({ name: 'run_command', script: 'x', explanation: 'Number the files' }, id).title).toBe('Number the files')
  })
})

describe('riskTags', () => {
  const panels = ['D:\\work', 'E:\\dst\\']
  it('tags deleting, force, recursion, admin and paths outside the panels', () => {
    expect(riskTags("Copy-PcItem -LiteralPath 'D:\\work\\a' -Destination 'E:\\dst'", panels)).toEqual([])
    expect(riskTags("Remove-Item -LiteralPath 'D:\\work\\a' -Recurse -Force", panels)).toEqual(['deletes', 'force', 'recursive'])
    expect(riskTags("Remove-ItemToRecycleBin -LiteralPath 'D:\\work\\a'", panels)).toEqual(['deletes'])
    expect(riskTags('Get-ChildItem -Recurse', panels)).toEqual([])
    expect(riskTags('Invoke-PcAdmin { Get-Date }', panels)).toEqual(['admin'])
    expect(riskTags("Copy-Item -LiteralPath 'C:\\Windows\\x' -Destination \"D:\\workshop\"", panels)).toEqual(['outside panels'])
    expect(riskTags("Copy-Item -LiteralPath 'C:/Windows/x' -Destination 'D:\\work'", panels)).toEqual(['outside panels'])
    expect(riskTags('Get-ChildItem -LiteralPath $env:APPDATA', panels)).toEqual(['outside panels'])
    expect(riskTags("Get-ChildItem -LiteralPath '~\\Documents'", panels)).toEqual(['outside panels'])
    expect(riskTags('rm x -Fo', panels)).toEqual(['force'])
  })
})

describe('formatRunResult', () => {
  const base = { script: 'Get-Date', success: true, denied: false, output: 'PS> Get-Date\nMonday', edited: false }
  it('reports success, failure and the output', () => {
    expect(formatRunResult(base)).toBe('The command succeeded.\nTerminal output:\nPS> Get-Date\nMonday')
    expect(formatRunResult({ ...base, success: false, output: '' })).toBe('The command failed.\nTerminal output: (none)')
    expect(formatRunResult({ ...base, success: false, denied: true, output: null })).toBe(
      'The command failed.\nAccess was denied: it needs administrator rights (Invoke-PcAdmin, on a new card).\nTerminal output: (not available)',
    )
  })
  it('says when the user edited it, and keeps the end of long output', () => {
    expect(formatRunResult({ ...base, edited: true, script: 'Get-Date -UFormat %s' })).toMatch(
      /^The user edited the command before running it:\nGet-Date -UFormat %s\nThe command succeeded\./,
    )
    const long = formatRunResult({ ...base, output: 'x'.repeat(9000) + 'END' })
    expect(long).toMatch(/Terminal output \(the last 8000 characters\):\n…x+END$/)
    expect(long.length).toBeLessThan(8100)
  })
})

describe('cards', () => {
  const card: Card = { title: 'Copy', script: 's', rows: [], tags: [], warnings: [], errors: [], job: null, check: false, status: 'pending', session: 1, where: 'C:\\' }
  it('adds a card to its tool entry and settles it', () => {
    let v = reduceAgent(emptyAgentView(), { t: 'tool', call: { id: 'c1', name: 'copy_items', args: '{}' } })
    v = addCard(v, 'c1', card)
    expect(v.entries[0].card).toEqual(card)
    v = settleCard(v, 'c1', { status: 'ran', note: 'ok' })
    expect(v.entries[0].card).toMatchObject({ status: 'ran', note: 'ok', script: 's' })
    expect(settleCard(v, 'nope', { status: 'ran' })).toBe(v)
  })
})

describe('saved scripts', () => {
  const dir = "C:\\Users\\o'neil\\scripts"
  const at = (name: string): string => `${dir}\\${name}.ps1`

  it('parses saveAs, arguments and the script tools', () => {
    expect(parseChangeArgs('run_command', { script: 'Get-Item .', explanation: 'x', saveAs: { name: 'Get-Thing', description: ' Gets it. ' }, arguments: '-Count 3' })).toEqual({
      name: 'run_command',
      script: 'Get-Item .',
      explanation: 'x',
      saveAs: { name: 'Get-Thing', description: 'Gets it.' },
      arguments: '-Count 3',
    })
    expect(parseChangeArgs('save_script', { name: 'Get-Thing', description: 'd', script: 'a\r\nb' })).toEqual({ name: 'save_script', script: 'a\nb', saveAs: { name: 'Get-Thing', description: 'd' } })
    expect(parseChangeArgs('run_script', { name: 'Get-Thing' })).toEqual({ name: 'run_script', script: 'Get-Thing', arguments: '' })
    expect(() => parseChangeArgs('save_script', { name: '..\\evil', description: 'd', script: 'x' })).toThrow(/name/)
    expect(() => parseChangeArgs('run_script', { name: 'Get-Thing', arguments: '-X \u202Eevil' })).toThrow(/invisible/)
    expect(() => parseChangeArgs('run_script', { name: 'Get-Thing', arguments: 'a\nb' })).toThrow(/invisible|control/)
  })

  it('saves the card script, then runs it by its full path', () => {
    const c = buildChange(parseChangeArgs('run_command', { script: 'Get-Item .', explanation: 'x', saveAs: { name: 'Get-Thing', description: 'd' }, arguments: '-Count 3' }), id, at)
    expect(c).toMatchObject({
      title: 'Save as Get-Thing.ps1 and run',
      script: 'Get-Item .',
      check: true,
      runs: true,
      job: null,
      save: { name: 'Get-Thing', description: 'd', path: at('Get-Thing') },
      runLine: "& 'C:\\Users\\o''neil\\scripts\\Get-Thing.ps1' -Count 3",
    })
    const s = buildChange(parseChangeArgs('save_script', { name: 'Get-Thing', description: 'd', script: 'x' }), id, at)
    expect(s).toMatchObject({ title: 'Save as Get-Thing.ps1', runs: false, runLine: null, save: { path: at('Get-Thing') } })
    const r = buildChange(parseChangeArgs('run_script', { name: 'Get-Thing' }), id, at)
    expect(r).toMatchObject({ title: 'Run Get-Thing.ps1', script: "& 'C:\\Users\\o''neil\\scripts\\Get-Thing.ps1'", check: true, runs: true, save: null, runLine: null })
    const plain = buildChange(parseChangeArgs('run_command', { script: 'x', explanation: 'e' }), id, at)
    expect(plain).toMatchObject({ save: null, runLine: null, runs: true })
  })
})
