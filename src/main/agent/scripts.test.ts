import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ScriptLibrary, scriptsDir, validScriptName } from './scripts'

const lib = (): ScriptLibrary => new ScriptLibrary(join(mkdtempSync(join(tmpdir(), 'pc-scripts-')), 'scripts'))
const today = (): string => new Date().toISOString().slice(0, 10)

describe('scriptsDir', () => {
  it('is the configured folder, else scripts next to the config', () => {
    expect(scriptsDir('', 'C:\\Users\\me\\AppData\\Roaming\\pwshCommander')).toBe('C:\\Users\\me\\AppData\\Roaming\\pwshCommander\\scripts')
    expect(scriptsDir('  D:\\tools\\ps  ', 'C:\\x')).toBe('D:\\tools\\ps')
  })
})

describe('validScriptName', () => {
  it('takes Verb-Noun style names only', () => {
    for (const ok of ['Get-LargestFile', 'Rename_PhotoByDate', 'a']) expect(validScriptName(ok), ok).toBe(true)
    for (const bad of ['', '1Get', 'Get.File', '..\\x', 'a/b', 'con', 'NUL', 'Com1', 'x'.repeat(65), 'Get File'])
      expect(validScriptName(bad), bad).toBe(false)
  })
})

describe('ScriptLibrary', () => {
  it('saves the script with a BOM and indexes it', () => {
    const l = lib()
    const path = l.save({ name: 'Get-LargestFile', description: 'Lists the biggest files.', script: 'param($Count = 5)\nGet-ChildItem' })
    expect(path).toBe(join(l.dir, 'Get-LargestFile.ps1'))
    const raw = readFileSync(path)
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(raw.subarray(3).toString('utf8')).toBe('param($Count = 5)\r\nGet-ChildItem\r\n')
    expect(l.exists('get-largestfile')).toBe(true)
    const md = l.index()
    expect(md).toContain('# pwshCommander scripts')
    expect(md).toContain('## Get-LargestFile\nLists the biggest files.\n')
    expect(md).toContain(`Path: \`${path}\` · saved ${today()}`)
  })

  it('replaces the section of a script saved again and keeps the rest', () => {
    const l = lib()
    l.save({ name: 'A-One', description: 'first', script: '1' })
    l.save({ name: 'B-Two', description: 'second', script: '2' })
    const md = join(l.dir, 'scripts.md')
    writeFileSync(md, readFileSync(md, 'utf8').replace('second', 'second, edited by me'))
    l.save({ name: 'a-one', description: 'first, new', script: '1b' })
    const text = l.index()
    expect(text.match(/## A-One/gi)).toHaveLength(1)
    expect(text).toContain('first, new')
    expect(text).not.toContain('first\n')
    expect(text).toContain('second, edited by me')
    expect(text.indexOf('## A-One')).toBeLessThan(text.indexOf('## B-Two'))
  })

  it('refuses a bad name and an empty script', () => {
    const l = lib()
    expect(() => l.save({ name: '..\\evil', description: '', script: 'x' })).toThrow(/name/i)
    expect(() => l.save({ name: 'Ok-Name', description: '', script: '  ' })).toThrow(/empty/i)
  })

  // 41 saves of two atomic writes each: on a busy disk (notices.test.ts reads node_modules alongside) it
  // nears vitest's 5 s default.
  it('reads a saved script and cuts a long index', { timeout: 20_000 }, () => {
    const l = lib()
    expect(l.index()).toBe('')
    expect(l.read('Nope')).toBeUndefined()
    l.save({ name: 'Get-It', description: 'd', script: 'Get-Item .' })
    expect(l.read('Get-It')).toBe('Get-Item .\r\n')
    for (let i = 0; i < 40; i++) l.save({ name: `S${i}`, description: 'x'.repeat(100), script: 'x' })
    const cut = l.index(1000)
    expect(cut.length).toBeLessThan(1200)
    expect(cut).toContain('scripts.md is longer')
  })
})
