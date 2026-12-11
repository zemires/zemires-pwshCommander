import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigFiles, writeFileAtomic } from './configFiles'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pc-config-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('config files', () => {
  it('writes atomically, replacing the file and leaving no .tmp', () => {
    const f = join(dir, 'sub', 'a.json')
    writeFileAtomic(f, 'one')
    writeFileAtomic(f, 'two')
    expect(readFileSync(f, 'utf8')).toBe('two')
    expect(readdirSync(join(dir, 'sub'))).toEqual(['a.json'])
  })

  it('patches config.json, keeping other fields', () => {
    const files = new ConfigFiles(dir)
    writeFileSync(files.configPath, JSON.stringify({ custom: 1, fontSize: 12 }))
    const merged = files.saveConfig({ showHidden: true })
    expect(merged.showHidden).toBe(true)
    expect(JSON.parse(readFileSync(files.configPath, 'utf8'))).toEqual({ custom: 1, showHidden: true })
  })

  it('creates keys.ps1 once and keeps session.json to known fields', () => {
    const files = new ConfigFiles(dir)
    files.ensureKeysFile()
    writeFileSync(files.keysPath, '# mine')
    files.ensureKeysFile()
    expect(readFileSync(files.keysPath, 'utf8')).toBe('# mine')
    expect(files.takeKeysMigrated()).toBeUndefined()

    expect(files.lastPaths()).toEqual({ left: '', right: '' })
    files.saveLastPaths({ left: 'C:\\', right: 'D:\\', evil: 'x' })
    expect(files.lastPaths()).toMatchObject({ left: 'C:\\', right: 'D:\\' })
    expect(readFileSync(files.sessionPath, 'utf8')).not.toContain('evil')
  })
})
