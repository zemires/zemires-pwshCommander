// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { buildElectronFeed, buildFeed, feedName, installerVersion } from '../scripts/tauri-feed'

describe('tauri feed', () => {
  it('reads the version from the NSIS bundle name', () => {
    expect(installerVersion('pwshCommander_0.9.0_x64-setup.exe')).toBe('0.9.0')
    expect(installerVersion('pwshCommander_1.2.3-beta.1_x64-setup.exe')).toBe('1.2.3-beta.1')
    expect(installerVersion('pwshCommander_0.9.0_x64-setup.exe.sig')).toBeUndefined()
    expect(installerVersion('pwshCommander-Setup-0.9.0.exe')).toBeUndefined()
  })

  it('writes latest.json for windows-x86_64 with the installer under Electron’s name', () => {
    expect(feedName('0.9.0')).toBe('pwshCommander-Setup-0.9.0.exe')
    expect(buildFeed('0.9.0', 'c2ln\n', 'https://x.example/feed/', new Date('2026-12-17T10:00:00Z'))).toEqual({
      version: '0.9.0',
      notes: '',
      pub_date: '2026-12-17T10:00:00.000Z',
      platforms: { 'windows-x86_64': { signature: 'c2ln', url: 'https://x.example/feed/pwshCommander-Setup-0.9.0.exe' } },
    })
  })

  it('writes latest.yml for the Electron build with the same installer, its size and SHA-512', () => {
    const installer = Buffer.from('not really an installer')
    const sha512 = createHash('sha512').update(installer).digest('base64')
    expect(buildElectronFeed('0.10.0', installer, new Date('2026-12-17T10:00:00Z'))).toBe(
      [
        'version: 0.10.0',
        'files:',
        '  - url: pwshCommander-Setup-0.10.0.exe',
        `    sha512: ${sha512}`,
        `    size: ${installer.length}`,
        'path: pwshCommander-Setup-0.10.0.exe',
        `sha512: ${sha512}`,
        "releaseDate: '2026-12-17T10:00:00.000Z'",
        '',
      ].join('\n'),
    )
  })
})
