// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUILD_ONLY, BUNDLED, NOTICES_FILE, nugetComponents } from '../scripts/notices'

const root = resolve(import.meta.dirname, '..')

// Whether the file is current needs cargo (the Rust crates): ci.yml and release.yml run `notices.ts --check`.
describe('third-party notices', () => {
  it('know whether every devDependency ships (BUNDLED or BUILD_ONLY in scripts/notices.ts)', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(pkg.dependencies ?? {}).toEqual({})
    const known = new Set([...BUNDLED, ...BUILD_ONLY])
    expect(Object.keys(pkg.devDependencies).filter((d) => !known.has(d))).toEqual([])
    expect([...known].filter((d) => !(d in pkg.devDependencies))).toEqual([])
  })

  it('carry the font, ConPTY and WebView2 notices', () => {
    const text = readFileSync(join(root, NOTICES_FILE), 'utf8')
    expect(text).toContain('Copyright 2025 The Stack Sans Project Authors')
    expect(text).toContain('ConPTY')
    expect(text).toContain('WebView2')
    expect(text).toContain('Rust crates (')
    expect(text).not.toContain('Electron')
  })

  it('carry SharpCompress in the version the bridge is built with, and the UnRAR terms its RAR decoder is under', () => {
    const csproj = readFileSync(join(root, 'bridge/PwshCommander.Bridge/PwshCommander.Bridge.csproj'), 'utf8')
    const version = /"SharpCompress" Version="([^"]+)"/.exec(csproj)?.[1]
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    const text = readFileSync(join(root, NOTICES_FILE), 'utf8').replace(/\r\n/g, '\n')
    expect(text).toContain(`SharpCompress ${version}`)
    expect(text).toContain('Copyright (c) 2014  Adam Hathcock')
    expect(text).toContain('re-create RAR compression algorithm, which is proprietary')
    expect(nugetComponents(root)).toContainEqual(
      expect.objectContaining({ name: 'SharpCompress', version, license: 'MIT', purl: `pkg:nuget/SharpCompress@${version}` }),
    )
  })

  it('carry SSH.NET and what it needs, in the versions the SFTP plugin ships', () => {
    const csproj = readFileSync(join(root, 'plugins/Sftp/PwshCommander.Sftp/PwshCommander.Sftp.csproj'), 'utf8')
    // The packages copied next to the plugin's dll are the ones with a generated path.
    const shipped = [...csproj.matchAll(/Include="([^"]+)" Version="([^"]+)" GeneratePathProperty/g)].map((m) => `${m[1]} ${m[2]}`)
    expect(shipped).toHaveLength(4)
    const text = readFileSync(join(root, NOTICES_FILE), 'utf8')
    for (const p of shipped) expect(text).toContain(p)
    expect(text).toContain('Copyright (c) Renci, Oleg Kapeljushnik, Gert Driesen and contributors')
    expect(text).toContain('The Legion of the Bouncy Castle Inc.')
    const components = nugetComponents(root)
    expect(components.map((c) => `${c.name} ${c.version}`)).toEqual(expect.arrayContaining(shipped))
    const refs = new Set(components.map((c) => c.ref))
    expect(components.flatMap((c) => c.deps).filter((d) => !refs.has(d))).toEqual([])
  })
})
