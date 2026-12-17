import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildPin, parseCrateVersions } from '../scripts/copilot-runtime-pin'

const X64 = '945145e30e011ffb5d1432485bae7cf49ad72d6d91b5b944653d11bf46bfdda0'
const ARM = '7aae64f6a29fcfedadee7cfc610e8b843ec8203bb8d4736f074c8efc27f7650a'
const CRATE = `# generated\nversion=1.0.128\ncopilot-win32-x64=${X64}\ncopilot-win32-arm64=${ARM}\ncopilot-linux-x64=${'0'.repeat(64)}\n`

describe('copilot runtime pin', () => {
  it('reads the crate file', () => {
    expect(parseCrateVersions(CRATE)).toEqual({ version: '1.0.128', hashes: { 'win32-x64': X64, 'win32-arm64': ARM } })
    expect(() => parseCrateVersions('version=1.0.128\n')).toThrow(/win32-x64/)
    expect(() => parseCrateVersions(`copilot-win32-x64=${X64}`)).toThrow(/version/)
  })

  it('writes what src-tauri/copilot-runtime.json holds', () => {
    const pin = buildPin(parseCrateVersions(CRATE), {
      'github-copilot-1.0.128-win32-x64.tgz': 117697389,
      'github-copilot-1.0.128-win32-arm64.tgz': 124783057,
    })
    expect(pin).toEqual(JSON.parse(readFileSync('src-tauri/copilot-runtime.json', 'utf8')))
    expect(() => buildPin(parseCrateVersions(CRATE), {})).toThrow(/no github-copilot-1.0.128-win32-x64.tgz/)
  })
})
