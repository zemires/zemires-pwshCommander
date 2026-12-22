// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): walks through cloud folders (OneDrive…), whose folders are reparse points like
// junctions: copy, move, pack, compare, sizes and facts enter them, while real links are not followed.
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { dir, s, useBridgeSession } from './bridgeSession'
import { useCloudRoots } from './cloudRoot'

describe('walks through cloud folders', () => {
  useBridgeSession()
  const cloudRoot = useCloudRoots()
  let n = 0

  const evaluate = async (expr: string): Promise<string> => {
    const file = join(dir, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }
  /** The same folder by another root: to Windows and to Move-PcItem another volume, so a move copies and deletes. */
  const otherVolume = (path: string): string => `\\\\localhost\\${path[0]}$${path.slice(2)}`
  /** A cloud folder's `photos` with top.txt and inner\pic.txt, both on the device. */
  const photos = (name: string): string => {
    const p = join(cloudRoot(join(dir, name), ['photos\\', 'photos\\inner\\']), 'photos')
    writeFileSync(join(p, 'top.txt'), 'top')
    writeFileSync(join(p, 'inner', 'pic.txt'), 'pic')
    return p
  }
  /** An ordinary folder with a file and a junction to a folder outside it. */
  const linked = (name: string): { src: string; outside: string } => {
    const src = join(dir, name)
    const outside = join(dir, `${name}-outside`)
    mkdirSync(src)
    mkdirSync(outside)
    writeFileSync(join(src, 'own.txt'), 'own')
    writeFileSync(join(outside, 'theirs.txt'), 'theirs')
    symlinkSync(outside, join(src, 'link'), 'junction')
    return { src, outside }
  }
  const text = (...path: string[]): string => readFileSync(join(...path), 'utf8')

  it('copies a cloud folder with everything in its subfolders', async () => {
    const src = photos('copy')
    const dst = join(dir, 'copy-to')
    mkdirSync(dst)
    expect(await evaluate(`Copy-PcItem -LiteralPath ${q(src)} -Destination ${q(dst)} 3>&1`)).toBe('')
    expect(text(dst, 'photos', 'inner', 'pic.txt')).toBe('pic')
    expect(text(src, 'inner', 'pic.txt')).toBe('pic')
  }, 60000)

  it('moves a cloud folder to another volume without losing its subfolders', async () => {
    const src = photos('move')
    const dst = join(dir, 'move-to')
    mkdirSync(dst)
    expect(await evaluate(`Move-PcItem -LiteralPath ${q(src)} -Destination ${q(otherVolume(dst))} 3>&1`)).toBe('')
    expect(text(dst, 'photos', 'top.txt')).toBe('top')
    expect(text(dst, 'photos', 'inner', 'pic.txt')).toBe('pic')
    expect(existsSync(src)).toBe(false)
  }, 60000)

  it('a move to another volume leaves a folder with a junction in place, and says so', async () => {
    const { src, outside } = linked('move-link')
    const dst = join(dir, 'move-link-to')
    mkdirSync(dst)
    const said = (await evaluate(`Move-PcItem -LiteralPath ${q(src)} -Destination ${q(otherVolume(dst))} 3>&1 | ForEach-Object { "$_" }`)).split(/\r?\n/)
    expect(said).toEqual([
      `Not followed (junction or link): ${join(src, 'link')}`,
      `Copied, but not deleted, because of the junctions or links in it: ${src}`,
    ])
    expect(text(dst, 'move-link', 'own.txt')).toBe('own')
    expect(text(src, 'own.txt')).toBe('own')
    expect(lstatSync(join(src, 'link')).isSymbolicLink()).toBe(true)
    expect(text(outside, 'theirs.txt')).toBe('theirs')
  }, 60000)

  it('moves a cloud folder into a zip without losing its subfolders', async () => {
    const src = photos('zip')
    const zip = join(dir, 'cloud.zip')
    expect(await evaluate(`Compress-PcArchive -LiteralPath ${q(join(dir, 'a.txt'))} -Destination ${q(zip)}; Move-PcArchiveItem -LiteralPath ${q(src)} -Destination ${q(zip + '\\')} 3>&1`)).toBe('')
    const out = join(dir, 'unzipped')
    await evaluate(`Expand-Archive -LiteralPath ${q(zip)} -DestinationPath ${q(out)}`)
    expect(text(out, 'photos', 'top.txt')).toBe('top')
    expect(text(out, 'photos', 'inner', 'pic.txt')).toBe('pic')
    expect(existsSync(src)).toBe(false)
  }, 60000)

  it('a move into a zip leaves junctions in the source, and says so', async () => {
    const { src, outside } = linked('zip-link')
    const zip = join(dir, 'link.zip')
    const said = await evaluate(
      `Compress-PcArchive -LiteralPath ${q(join(dir, 'a.txt'))} -Destination ${q(zip)}; Move-PcArchiveItem -LiteralPath ${q(src)} -Destination ${q(zip + '\\')} 3>&1 | ForEach-Object { "$_" }`,
    )
    expect(said).toBe(`Not moved (junction or link): ${join(src, 'link')}`)
    expect(existsSync(join(src, 'own.txt'))).toBe(false)
    expect(lstatSync(join(src, 'link')).isSymbolicLink()).toBe(true)
    expect(text(outside, 'theirs.txt')).toBe('theirs')
  }, 60000)

  it('sizes, compare and facts count online-only files in subfolders without reading them', async () => {
    const root = cloudRoot(join(dir, 'online'), ['README.md', 'sub\\', 'sub\\deep.txt'])
    symlinkSync(join(dir, 'sub'), join(root, 'link'), 'junction')
    writeFileSync(join(dir, 'sub', 'linked.txt'), 'not counted')
    expect(await s.request('dirSize', { path: root })).toEqual({ size: 200, files: 2, dirs: 1 })

    const other = join(dir, 'online-other')
    mkdirSync(join(other, 'sub'), { recursive: true })
    expect(await evaluate(`(Compare-PcFolder ${q(root)} ${q(other)}).Path -join ','`)).toBe('link,README.md,sub\\deep.txt')

    const d = await s.request('describe', { path: root, maxBytes: 65536 })
    const row = (label: string): string | undefined => d.facts.rows.find((r) => r.label === label)?.value
    expect(row('Files')).toBe('2')
    expect(row('Attributes') ?? '').not.toContain('link')
    expect(row('Well-known files')).toBeUndefined()

    // What transfers to a content store (Azure, S3…) use.
    const store = `[PwshCommander.Bridge.CloudFiles].Assembly.GetType('PwshCommander.Bridge.FileSystemStore')`
    expect(await evaluate(`$t = ${store}; "$($t::IsLink(${q(join(root, 'sub'))})),$($t::IsLink(${q(join(root, 'link'))})),$($t::Instance.FolderSize(${q(root)}, [Threading.CancellationToken]::None))"`)).toBe('False,True,200')
  }, 60000)
})
