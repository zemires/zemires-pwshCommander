// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')

/** electron-builder's key for the uninstall entry: a UUID v5 of the appId in its own namespace. */
function electronBuilderGuid(appId: string): string {
  const ns = Buffer.from('50e065bc313411e69bab38c9862bdaf3', 'hex')
  const h = createHash('sha1').update(Buffer.concat([ns, Buffer.from(appId)])).digest().subarray(0, 16)
  h[6] = (h[6] & 0x0f) | 0x50
  h[8] = (h[8] & 0x3f) | 0x80
  const x = h.toString('hex')
  return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20)].join('-')
}

/** The Electron build's appId (electron-builder.yml, removed with Electron): the Tauri build's identifier too. */
const ELECTRON_APP_ID = 'ch.zemires.pwshcommander'

describe('installer hooks', () => {
  it('find the Electron build under the key electron-builder derived from its appId', () => {
    const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')) as { identifier: string }
    expect(conf.identifier).toBe(ELECTRON_APP_ID)
    const hooks = readFileSync(join(root, 'src-tauri', 'nsis', 'hooks.nsh'), 'utf8')
    const guid = /^!define PC_ELECTRON_GUID "([^"]+)"/m.exec(hooks)?.[1]
    expect(guid).toBe(electronBuilderGuid(ELECTRON_APP_ID))
    expect(guid).toBe('34ae2e20-d05f-5c0f-bdce-69bb453b2ff2')
  })
})
