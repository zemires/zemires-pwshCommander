import { describe, expect, it } from 'vitest'
import { buildFeed, feedName, installerVersion } from '../../scripts/tauri-feed'

describe('tauri feed', () => {
  it('reads the version from the NSIS bundle name', () => {
    expect(installerVersion('pwshCommander (Tauri)_0.9.0_x64-setup.exe')).toBe('0.9.0')
    expect(installerVersion('pwshCommander_1.2.3-beta.1_x64-setup.exe')).toBe('1.2.3-beta.1')
    expect(installerVersion('pwshCommander (Tauri)_0.9.0_x64-setup.exe.sig')).toBeUndefined()
    expect(installerVersion('pwshCommander-Setup-0.9.0.exe')).toBeUndefined()
  })

  it('writes latest.json for windows-x86_64 with the renamed installer', () => {
    expect(feedName('0.9.0')).toBe('pwshCommander-Tauri-Setup-0.9.0.exe')
    expect(buildFeed('0.9.0', 'c2ln\n', 'https://x.example/feed/', new Date('2026-12-17T10:00:00Z'))).toEqual({
      version: '0.9.0',
      notes: '',
      pub_date: '2026-12-17T10:00:00.000Z',
      platforms: { 'windows-x86_64': { signature: 'c2ln', url: 'https://x.example/feed/pwshCommander-Tauri-Setup-0.9.0.exe' } },
    })
  })
})
