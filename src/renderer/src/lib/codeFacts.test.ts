// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { codeFactRows, codeFacts } from './codeFacts'
import { EXPLAIN_TOOLS, explainToolStep, insideProject, normalizePath } from './explainTools'

describe('codeFacts (#174)', () => {
  it('counts code, comment and blank lines, types, functions and imports of TypeScript', () => {
    const ts = [
      "import { a } from './a'",
      "import b from 'b'",
      '',
      '// a comment',
      '/* a block',
      '   still */',
      'export interface Thing { x: number }',
      'export class Box {}',
      'export function run(): void {}',
      'const add = (x: number) => x + 1',
    ].join('\n')
    expect(codeFacts(ts, 'C:\\p\\main.ts')).toEqual({ language: 'TypeScript', lines: 10, code: 6, comment: 3, blank: 1, types: 2, functions: 2, imports: 2 })
  })

  it('knows PowerShell and Python, not unknown types', () => {
    const ps = '<#\n.SYNOPSIS\n#>\nfunction Get-A { 1 }\nfilter Out-B { $_ }\n. .\\lib.ps1\nImport-Module Foo\n# done'
    expect(codeFacts(ps, 'x.ps1')).toMatchObject({ language: 'PowerShell', comment: 4, code: 4, functions: 2, imports: 2 })
    expect(codeFacts('import os\nclass A:\n    def f(self):\n        """doc"""\n', 'a.py')).toMatchObject({ types: 1, functions: 1, imports: 1, comment: 1 })
    expect(codeFacts('x', 'a.unknown')).toBeNull()
    expect(codeFacts('x', 'a.json')).toBeNull()
  })

  it('gives rows, saying when only the start was read', () => {
    const f = codeFacts('fn main() {}\n', 'a.rs')!
    const rows = codeFactRows(f, true)
    expect(rows[0]).toEqual({ label: 'Language', value: 'Rust' })
    expect(rows.find((r) => r.label === 'Lines of code')?.value).toBe('1 (in the part read)')
    expect(rows.find((r) => r.label === 'Functions')?.value).toBe('1 (approximate)')
    expect(rows.find((r) => r.label === 'Types')).toBeUndefined()
  })
})

describe('explain read tools (#174)', () => {
  it('normalizes paths and keeps them inside the project', () => {
    expect(normalizePath('C:\\p\\src\\..\\lib/./a.ts')).toBe('C:\\p\\lib\\a.ts')
    expect(normalizePath('C:\\..\\x')).toBe('')
    expect(normalizePath('\\\\srv\\share\\a\\..\\b')).toBe('\\\\srv\\share\\b')
    expect(insideProject('C:\\P\\src\\a.ts', 'C:\\p')).toBe(true)
    expect(insideProject('C:\\p', 'C:\\p\\')).toBe(true)
    expect(insideProject('C:\\proj2\\a.ts', 'C:\\p')).toBe(false)
  })

  it('offers read_file, list_dir and find_items, relative to the file and only in the project', () => {
    expect(EXPLAIN_TOOLS.map((t) => t.name).sort()).toEqual(['find_items', 'list_dir', 'read_file'])
    const call = (name: string, args: object) => ({ id: '1', name, args: JSON.stringify(args) })
    expect(explainToolStep(call('read_file', { path: 'util.ts' }), 'C:\\p\\src', 'C:\\p')).toMatchObject({ op: 'read', path: 'C:\\p\\src\\util.ts' })
    expect(explainToolStep(call('read_file', { path: '..\\..\\secret.txt' }), 'C:\\p\\src', 'C:\\p')).toBe('Error: outside the project (C:\\p)')
    expect(explainToolStep(call('read_file', { path: 'D:\\x.txt' }), 'C:\\p\\src', 'C:\\p')).toMatch(/^Error: outside/)
    expect(explainToolStep(call('list_dir', { path: '.' }), 'C:\\p\\src', 'C:\\p')).toMatchObject({ op: 'list', path: 'C:\\p\\src' })
    expect(explainToolStep(call('find_items', { name: '*.ts' }), 'C:\\p\\src', 'C:\\p')).toMatchObject({ op: 'find', args: { paths: ['C:\\p'] } })
    expect(explainToolStep(call('dir_size', { path: '.' }), 'C:\\p', 'C:\\p')).toBe('Error: dir_size is not available here')
    expect(explainToolStep(call('read_file', {}), 'C:\\p', 'C:\\p')).toBe('Error: path is required')
  })
})
