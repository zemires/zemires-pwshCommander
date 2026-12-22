// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildPin, parseCrateVersions, type RuntimePin } from '../scripts/copilot-runtime-pin'

const X64 = '945145e30e011ffb5d1432485bae7cf49ad72d6d91b5b944653d11bf46bfdda0'
const ARM = '7aae64f6a29fcfedadee7cfc610e8b843ec8203bb8d4736f074c8efc27f7650a'
const crateFile = (version: string, x64: string, arm: string): string =>
  `# generated\nversion=${version}\ncopilot-win32-x64=${x64}\ncopilot-win32-arm64=${arm}\ncopilot-linux-x64=${'0'.repeat(64)}\n`
const CRATE = crateFile('1.0.128', X64, ARM)

describe('copilot runtime pin', () => {
  it('reads the crate file', () => {
    expect(parseCrateVersions(CRATE)).toEqual({ version: '1.0.128', hashes: { 'win32-x64': X64, 'win32-arm64': ARM } })
    expect(() => parseCrateVersions('version=1.0.128\n')).toThrow(/win32-x64/)
    expect(() => parseCrateVersions(`copilot-win32-x64=${X64}`)).toThrow(/version/)
  })

  it('names the release assets', () => {
    const pin = buildPin(parseCrateVersions(CRATE), {
      'github-copilot-1.0.128-win32-x64.tgz': 1,
      'github-copilot-1.0.128-win32-arm64.tgz': 2,
    })
    expect(pin.assets['win32-x64']).toEqual({
      url: 'https://github.com/github/copilot-cli/releases/download/v1.0.128/github-copilot-1.0.128-win32-x64.tgz',
      sha256: X64,
      size: 1,
    })
    expect(() => buildPin(parseCrateVersions(CRATE), {})).toThrow(/no github-copilot-1.0.128-win32-x64.tgz/)
  })

  // The version, hashes and sizes are the file's own, so an SDK update needs no change here; that they are the
  // crate's is checked in Rust (runtime.rs `the_pin_matches_the_copilot_sdk_crate`).
  it('writes src-tauri/copilot-runtime.json in the form it has', () => {
    const file = JSON.parse(readFileSync('src-tauri/copilot-runtime.json', 'utf8')) as RuntimePin
    const x64 = file.assets['win32-x64']
    const arm = file.assets['win32-arm64']
    const pin = buildPin(parseCrateVersions(crateFile(file.version, x64.sha256, arm.sha256)), {
      [`github-copilot-${file.version}-win32-x64.tgz`]: x64.size,
      [`github-copilot-${file.version}-win32-arm64.tgz`]: arm.size,
    })
    expect(pin).toEqual(file)
  })
})
