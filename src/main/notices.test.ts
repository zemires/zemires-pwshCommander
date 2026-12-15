import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUILD_ONLY, BUNDLED, NOTICES_FILE, buildNotices } from '../../scripts/notices'

const root = resolve(import.meta.dirname, '../..')

describe('third-party notices', () => {
  it('are current (run pnpm notices after a dependency change)', () => {
    const committed = readFileSync(join(root, NOTICES_FILE), 'utf8').replace(/\r\n/g, '\n')
    expect(committed === buildNotices(root)).toBe(true)
  })

  it('know whether every devDependency ships (BUNDLED or BUILD_ONLY in scripts/notices.ts)', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>
    }
    const known = new Set([...BUNDLED, ...BUILD_ONLY])
    expect(Object.keys(pkg.devDependencies).filter((d) => !known.has(d))).toEqual([])
    expect([...known].filter((d) => !(d in pkg.devDependencies))).toEqual([])
  })

  it('carry the copyleft and font notices', () => {
    const text = buildNotices(root)
    expect(text).toContain('LICENSES.chromium.html')
    expect(text).toContain('GNU Lesser')
    expect(text).toContain('Copyright 2025 The Stack Sans Project Authors')
    expect(text).toContain('Copyright (c) 2011-2016 Ryan Prichard')
  })
})
