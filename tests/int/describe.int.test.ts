// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the describe op behind the explain viewer, built-in and content describers.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { dir, s, useBridgeSession } from './bridgeSession'
import * as ps from '../../src/renderer/src/lib/ps'

describe('PwshSession + bridge', () => {
  useBridgeSession()

  // The explain viewer's facts (#174, Describe.cs).
  it('describes files, folders, zip archives and their entries, programs and items (describe)', async () => {
    const root = join(dir, 'explain')
    mkdirSync(join(root, 'sub'), { recursive: true })
    const row = (d: { facts: { rows: { label: string; value: string; bytes?: number }[] } }, label: string) => d.facts.rows.find((r) => r.label === label)

    // Text: encoding, line endings, lines, hash, the excerpt.
    const text = join(root, 'notes.txt')
    writeFileSync(text, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('one\r\ntwo\r\nthree')]))
    const t = await s.request('describe', { path: text, maxBytes: 65536 })
    expect(t).toMatchObject({ path: text, kind: 'file', describer: 'generic', provider: 'FileSystem' })
    // The built-in describer's version with its shipped instructions' (resources/agent/describers).
    expect(t.version).toMatch(/^2\/[0-9a-f]{12}$/)
    expect(t.instructions).toMatch(/^Explain what this file is/)
    expect(t.stamp).toMatch(/^18\|\d+$/)
    expect(row(t, 'Size')?.bytes).toBe(18)
    expect(row(t, 'Encoding')?.value).toBe('UTF-8 with BOM')
    expect(row(t, 'Line endings')?.value).toBe('CRLF')
    expect(row(t, 'Lines')?.value).toBe('3')
    expect(row(t, 'SHA-256')?.value).toMatch(/^[0-9A-F]{64}$/)
    expect(t.text).toBe('one\r\ntwo\r\nthree')
    expect(t.facts.rows[0].label).toBe('Type')

    // A binary with an unknown extension: its type from its bytes, a hex dump for the model.
    const bin = join(root, 'blob.pcx-unknown')
    writeFileSync(bin, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]))
    const b = await s.request('describe', { path: bin, maxBytes: 65536 })
    expect(row(b, 'Type')?.value).toBe('PNG image')
    expect(b.text).toMatch(/^0000 {2}89 50 4E 47/)
    expect(row(b, 'Encoding')).toBeUndefined()

    // A folder: counts, size, by extension.
    writeFileSync(join(root, 'sub', 'a.md'), '# A')
    const f = await s.request('describe', { path: root, maxBytes: 65536 })
    expect(f).toMatchObject({ kind: 'folder', describer: 'folder', stamp: '' })
    expect(row(f, 'Files')?.value).toBe('3')
    expect(row(f, 'Folders')?.value).toBe('1')
    expect(f.facts.markdown).toContain('By extension')
    // Its tree, for the model and (as a ```tree fence) for the dialog.
    expect(f.text).toBe('blob.pcx-unknown  # 48 bytes\nnotes.txt  # 18 bytes\nsub/\n  a.md  # 3 bytes')
    expect(f.facts.markdown).toContain(`**Contents**\n\n\`\`\`tree\n${f.text}\n\`\`\``)

    // A zip archive, an entry in it and a folder in it.
    const zip = join(dir, 'explain.zip')
    expect((await s.request('run', { kind: 'typed', script: ps.packCmd(q(root), zip) }))?.success).toBe(true)
    const z = await s.request('describe', { path: zip, maxBytes: 65536 })
    expect(z.describer).toBe('archive')
    expect(row(z, 'Files')?.value).toBe('3')
    expect(z.text).toContain('explain/sub/a.md')
    const e = await s.request('describe', { path: join(zip, 'explain', 'notes.txt'), maxBytes: 65536 })
    expect(e).toMatchObject({ kind: 'file', describer: 'generic', text: 'one\r\ntwo\r\nthree' })
    expect(row(e, 'CRC-32')?.value).toMatch(/^[0-9A-F]{8}$/)
    expect(e.facts.summary).toContain('in a zip archive')
    const zf = await s.request('describe', { path: join(zip, 'explain', 'sub'), maxBytes: 65536 })
    expect(zf).toMatchObject({ kind: 'folder', describer: 'folder' })
    expect(row(zf, 'Files')?.value).toBe('1')

    // A program: version info, the PE header, the signature.
    const notepad = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'notepad.exe')
    if (existsSync(notepad)) {
      const p = await s.request('describe', { path: notepad, maxBytes: 4096 })
      expect(p.describer).toBe('executable')
      expect(row(p, 'Machine')?.value).toMatch(/x64|ARM64/)
      expect(row(p, 'Kind')?.value).toContain('Windows GUI')
    }

    // An item of another provider: its properties.
    const env = await s.request('describe', { path: 'Env:\\PWSHCMD_PIPE', maxBytes: 4096 })
    expect(env).toMatchObject({ kind: 'item', describer: 'item' })
    expect(row(env, 'Provider')?.value).toBe('Environment')
    expect(env.text).toContain('PWSHCMD_PIPE')

    await expect(s.request('describe', { path: join(root, 'nope.txt'), maxBytes: 4096 })).rejects.toThrow()
  }, 60000)

  it('describes Office documents in parts, data, logs and code with its project (content describers)', async () => {
    const root = join(dir, 'content')
    mkdirSync(join(root, 'proj', 'src', 'logs'), { recursive: true })
    const row = (d: { facts: { rows: { label: string; value: string }[] } }, label: string) => d.facts.rows.find((r) => r.label === label)?.value

    // A workbook with two sheets, written as the zip it is; with a small maxBytes its sheets become parts.
    const xlsx = join(root, 'budget.xlsx')
    const sheet = (rows: string[][]): string =>
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
        .map((r, i) => `<row r="${i + 1}">${r.map((v, j) => `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join('')}</row>`)
        .join('')}</sheetData></worksheet>`
    // Only a sheet's first 21 rows are read: long cells make each sheet worth a part.
    const long = Array.from({ length: 30 }, (_, i) => [`Item ${i} ${'lorem '.repeat(8)}`, `${i * 10}`, 'note '.repeat(8)])
    const entries: Record<string, string> = {
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      'docProps/core.xml':
        '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Budget 2027</dc:title><dc:creator>Finance</dc:creator></cp:coreProperties>',
      'xl/workbook.xml':
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Income" sheetId="1" r:id="rId1"/><sheet name="Costs" sheetId="2" r:id="rId2"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml': sheet([['Source', 'Amount', 'Note'], ...long]),
      'xl/worksheets/sheet2.xml': sheet([['Cost', 'Amount', 'Note'], ...long]),
    }
    const zipScript = [
      'Add-Type -AssemblyName System.IO.Compression',
      `$fs = [IO.File]::Create(${q(xlsx)}); $za = [IO.Compression.ZipArchive]::new($fs, 'Create')`,
      ...Object.entries(entries).map(
        ([n, t]) => `$w = [IO.StreamWriter]::new($za.CreateEntry(${q(n)}).Open()); $w.Write(${q(t)}); $w.Dispose()`,
      ),
      '$za.Dispose(); $fs.Dispose()',
    ].join('; ')
    expect((await s.request('run', { kind: 'typed', script: zipScript }))?.success).toBe(true)
    const x = await s.request('describe', { path: xlsx, maxBytes: 4096 })
    expect(x).toMatchObject({ describer: 'office' })
    expect(row(x, 'Title')).toBe('Budget 2027')
    expect(row(x, 'Author')).toBe('Finance')
    expect(row(x, 'Sheets')).toContain('Income')
    expect(x.parts?.map((p) => p.title)).toEqual(['Income', 'Costs'])
    expect(x.parts?.[0].text).toContain('Item 3')
    expect(x.instructions).toMatch(/^Explain this Office document/)
    expect(x.combine).toMatch(/^Explain the whole document/)
    expect(x.perPart).toContain('At most 400 words')
    const whole = await s.request('describe', { path: xlsx, maxBytes: 1_048_576 })
    expect(whole.parts).toBeUndefined()
    expect(whole.text).toContain('Costs')

    // CSV: delimiter, columns, rows, a column table.
    const csv = join(root, 'people.csv')
    writeFileSync(csv, 'name;age;city\r\nAda;36;London\r\nAlan;41;Wilmslow\r\n')
    const c = await s.request('describe', { path: csv, maxBytes: 65536 })
    expect(c.describer).toBe('data')
    expect(row(c, 'Delimiter')).toBe('semicolon')
    expect(row(c, 'Columns')).toBe('3')
    expect(row(c, 'Rows')).toBe('2')
    expect(c.facts.markdown).toContain('age')

    // JSON.
    const json = join(root, 'settings.json')
    writeFileSync(json, JSON.stringify({ name: 'x', port: 80, tags: [1] }))
    const j = await s.request('describe', { path: json, maxBytes: 65536 })
    expect(j.describer).toBe('data')
    expect(row(j, 'Top level')).toBe('object')
    expect(row(j, 'Keys')).toContain('port')

    // A log: counts, timestamps, distinct errors (numbers normalized).
    const log = join(root, 'app.log')
    writeFileSync(
      log,
      [
        '2026-12-18 10:00:00 INFO start',
        '2026-12-18 10:00:01 ERROR connection 17 refused',
        '2026-12-18 10:00:02 WARN slow',
        '2026-12-18 10:00:03 ERROR connection 42 refused',
      ].join('\n'),
    )
    const l = await s.request('describe', { path: log, maxBytes: 65536 })
    expect(l.describer).toBe('log')
    expect(row(l, 'Errors')).toBe('2')
    expect(row(l, 'Warnings')).toBe('1')
    expect(row(l, 'First timestamp')).toBe('2026-12-18 10:00:00')
    expect(l.facts.rows.filter((r) => r.label === 'Lines')).toHaveLength(1)
    expect(l.text).toContain('Distinct error lines')

    // Code: its project folder (package.json) and the local imports that exist.
    writeFileSync(join(root, 'proj', 'package.json'), '{}')
    writeFileSync(join(root, 'proj', 'src', 'util.ts'), 'export const x = 1\n')
    const main = join(root, 'proj', 'src', 'main.ts')
    writeFileSync(main, "import { x } from './util'\nimport fs from 'node:fs'\nimport { y } from './missing'\nexport function run() { return x }\n")
    const k = await s.request('describe', { path: main, maxBytes: 65536 })
    expect(k).toMatchObject({ describer: 'code', project: join(root, 'proj'), tools: ['read'] })
    expect(k.imports).toEqual([join(root, 'proj', 'src', 'util.ts')])
    expect(row(k, 'Local imports')).toBe('1')
    expect(k.instructions).toMatch(/^Explain this source file/)
    // A PowerShell script is a program and code: its signature row stays, the code describer explains it.
    const ps1 = join(root, 'proj', 'src', 'tool.ps1')
    writeFileSync(join(root, 'proj', 'src', 'lib.ps1'), 'function Get-X { 1 }\n')
    writeFileSync(ps1, '. $PSScriptRoot\\lib.ps1\nGet-X\n')
    const p = await s.request('describe', { path: ps1, maxBytes: 65536 })
    expect(p.describer).toBe('code')
    expect(row(p, 'Signature')).toBeDefined()
    expect(p.imports).toEqual([join(root, 'proj', 'src', 'lib.ps1')])
  }, 60000)
})
