import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DropFiles } from './dropFiles'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
function store(): DropFiles {
  const root = mkdtempSync(join(tmpdir(), 'pc-drop-'))
  roots.push(root)
  return new DropFiles(root)
}
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s)

describe('DropFiles', () => {
  it('writes chunks of each file into one folder per drop', () => {
    const d = store()
    const id = d.start()
    const a = d.write(id, 0, 'mail.msg', bytes('hello '))
    expect(d.write(id, 0, 'mail.msg', bytes('world'))).toBe(a)
    expect(readFileSync(a, 'utf8')).toBe('hello world')
    expect(basename(a)).toBe('mail.msg')
  })

  it('makes names safe and unique, and marks the files as from the Internet', () => {
    const d = store()
    const id = d.start()
    const a = d.write(id, 0, 'x.txt', bytes('1'))
    const b = d.write(id, 1, 'X.txt', bytes('2'))
    const c = d.write(id, 2, '..\\evil.txt', bytes('3'))
    expect(basename(b)).toBe('X (2).txt')
    expect(dirname(c)).toBe(dirname(a))
    expect(basename(c)).toBe('.._evil.txt')
    if (process.platform === 'win32') expect(readFileSync(`${a}:Zone.Identifier`, 'utf8')).toContain('ZoneId=3')
  })

  it('refuses unknown or ended drops', () => {
    const d = store()
    expect(() => d.write(99, 0, 'a', bytes('x'))).toThrow()
    const id = d.start()
    d.end(id)
    expect(() => d.write(id, 0, 'a', bytes('x'))).toThrow()
  })
})
