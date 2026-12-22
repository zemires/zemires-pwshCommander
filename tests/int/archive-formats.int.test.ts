// Integration test (pnpm test:int): archives other than zip (7z, RAR, the tar family, single compressed files):
// which files are archives, listing, viewing and unpacking. Writing them: archive-write.int.test.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dir, s, useBridgeSession } from './bridgeSession'
import { q } from '../../src/renderer/src/lib/ps'

const typed = (script: string) => s.request('run', { kind: 'typed', script })

/** Runs a PowerShell expression in the session and returns its output lines. */
async function lines(expr: string): Promise<string[]> {
  const file = join(dir, 'lines.txt')
  await typed(`${expr} | Set-Content -LiteralPath ${q(file)}`)
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
}

describe('PwshSession + bridge', () => {
  useBridgeSession()

  describe('archive formats', () => {
    it('knows the archive extensions, longer ones first', async () => {
      const exts = await lines('[PwshCommander.Bridge.ArchiveFormats]::Extensions')
      expect([...exts].sort()).toEqual(
        ['.zip', '.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tbz', '.tar.zst', '.tzst', '.tar.xz', '.txz', '.7z', '.rar', '.gz', '.bz2', '.zst', '.xz'].sort(),
      )
      expect(exts.indexOf('.tar.gz')).toBeLessThan(exts.indexOf('.gz'))
    })

    it('takes a folder named like an archive for a folder', async () => {
      mkdirSync(join(dir, 'folder.7z', 'in'), { recursive: true })
      writeFileSync(join(dir, 'folder.7z', 'in', 'x.txt'), 'x')
      expect(await s.request('list', { path: join(dir, 'folder.7z', 'in') })).toMatchObject({ provider: 'FileSystem' })
    })
  })
})
