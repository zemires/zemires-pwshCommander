import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..', '..')

/** electron-builder's key for the uninstall entry: a UUID v5 of the appId in its own namespace. */
function electronBuilderGuid(appId: string): string {
  const ns = Buffer.from('50e065bc313411e69bab38c9862bdaf3', 'hex')
  const h = createHash('sha1').update(Buffer.concat([ns, Buffer.from(appId)])).digest().subarray(0, 16)
  h[6] = (h[6] & 0x0f) | 0x50
  h[8] = (h[8] & 0x3f) | 0x80
  const x = h.toString('hex')
  return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20)].join('-')
}

describe('installer hooks', () => {
  it('find the Electron build under the key electron-builder derives from its appId', () => {
    const appId = /^appId:\s*(\S+)/m.exec(readFileSync(join(root, 'electron-builder.yml'), 'utf8'))?.[1]
    expect(appId).toBe('ch.zemires.pwshcommander')
    const hooks = readFileSync(join(root, 'src-tauri', 'nsis', 'hooks.nsh'), 'utf8')
    const guid = /^!define PC_ELECTRON_GUID "([^"]+)"/m.exec(hooks)?.[1]
    expect(guid).toBe(electronBuilderGuid(appId!))
  })
})
