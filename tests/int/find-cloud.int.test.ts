// Integration test (pnpm test:int): Find-PcItem in a cloud folder (OneDrive…) with online-only files.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { dir, s, useBridgeSession } from './bridgeSession'
import { testsDir } from './helpers'

describe('Find-PcItem in a cloud folder', () => {
  useBridgeSession()
  let root = ''
  const fixture = (...args: string[]): void =>
    void execFileSync('pwsh', ['-NoProfile', '-File', resolve(testsDir, 'fixtures/cloud-root.ps1'), root, ...args], { stdio: 'pipe' })

  /** Names found (relative to the root), warnings, and the files whose content could not be read. */
  const find = async (args: string): Promise<{ found: string[]; warnings: string[]; read: string[] }> => {
    const report = join(dir, 'report.json')
    const script =
      `$r = @(Find-PcItem ${q(root)} ${args} -WarningVariable w -WarningAction SilentlyContinue -ErrorVariable e -ErrorAction SilentlyContinue); ` +
      `@{ found = @($r.FullName); warnings = @($w | ForEach-Object { "$_" }); read = @($e | ForEach-Object { "$($_.TargetObject)" }) } | ConvertTo-Json | Set-Content -LiteralPath ${q(report)}`
    expect((await s.request('run', { kind: 'typed', script }))?.success).toBe(true)
    const r = JSON.parse(readFileSync(report, 'utf8')) as { found: (string | null)[]; warnings: string[]; read: string[] }
    const rel = (p: string): string => p.slice(root.length + 1)
    return { found: r.found.filter((p) => p !== null).map(rel).sort(), warnings: r.warnings, read: r.read.map(rel).sort() }
  }

  beforeAll(() => {
    root = join(dir, 'cloud')
    mkdirSync(root)
    fixture()
    writeFileSync(join(root, 'sub', 'local.txt'), 'needle')
    mkdirSync(join(dir, 'elsewhere'))
    writeFileSync(join(dir, 'elsewhere', 'linked.txt'), 'needle')
    symlinkSync(join(dir, 'elsewhere'), join(root, 'junction'), 'junction')
  }, 60000)
  afterAll(() => {
    if (root) fixture('-Unregister')
  })

  it('finds online-only files by name in all subfolders without reading them; junctions are not entered', async () => {
    expect(await find('*.txt')).toEqual({ found: ['cloud.txt', 'sub\\deep.txt', 'sub\\local.txt'], warnings: [], read: [] })
    expect((await find('* -Directory')).found).toEqual(['junction', 'sub'])
  }, 30000)

  it('a name search does not download zip archives to look inside, and says so', async () => {
    const r = await find('* -File -SearchArchive')
    expect(r.found).toEqual(['cloud.txt', 'sub\\deep.txt', 'sub\\local.txt', 'sub\\pack.zip'])
    expect(r.read).toEqual([])
    expect(r.warnings).toEqual(['Not searched inside 1 online-only zip archive (it would be downloaded).'])
  }, 30000)

  it('a text search reads online-only files, which downloads them, but only those whose name matches', async () => {
    // No provider runs here, so each download that is asked for fails.
    expect(await find('*.txt -Text needle')).toEqual({ found: ['sub\\local.txt'], warnings: [], read: ['cloud.txt', 'sub\\deep.txt'] })
    expect((await find('deep* -Text needle')).read).toEqual(['sub\\deep.txt'])
    expect((await find('*.md -Text needle -SearchArchive')).read).toEqual(['sub\\pack.zip'])
  }, 30000)
})
