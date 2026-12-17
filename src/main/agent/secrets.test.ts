import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SecretStore, type Cipher } from './secrets'

// Reverses the text: good enough to tell stored bytes from the plain value.
const reverse: Cipher = {
  available: () => true,
  encrypt: (t) => Buffer.from([...t].reverse().join(''), 'utf8'),
  decrypt: (b) => [...b.toString('utf8')].reverse().join(''),
}

const file = (): string => join(mkdtempSync(join(tmpdir(), 'pc-secrets-')), 'secrets.json')

describe('SecretStore', () => {
  it('round-trips and never stores the plain value', () => {
    const path = file()
    new SecretStore(path, reverse).set('openai', 'sk-plain-123')
    expect(readFileSync(path, 'utf8')).not.toContain('sk-plain-123')
    const s = new SecretStore(path, reverse)
    expect(s.get('openai')).toBe('sk-plain-123')
    expect(s.status(['openai', 'other'])).toEqual({ openai: true, other: false })
  })

  it('lists the ids it holds', () => {
    const s = new SecretStore(file(), reverse)
    expect(s.ids()).toEqual([])
    s.set('a', '1')
    s.set('b#github-login', 'octo')
    expect(s.ids()).toEqual(['a', 'b#github-login'])
  })

  it('drops the tokens of the retired GitHub sign-in, nothing else', () => {
    const s = new SecretStore(file(), reverse)
    s.set('gh', 'ghu_token')
    s.set('gh#github-login', 'octocat')
    s.set('claude', 'sk-ant')
    // A login whose token was already removed by hand.
    s.set('old#github-login', 'octocat')
    expect(s.dropGithubSignIns()).toEqual(['gh', 'old'])
    expect(s.ids()).toEqual(['claude'])
    expect(s.dropGithubSignIns()).toEqual([])
  })

  it('deletes with an empty value', () => {
    const s = new SecretStore(file(), reverse)
    s.set('a', 'x')
    s.set('a', '')
    expect(s.has('a')).toBe(false)
  })

  it('treats a corrupt file as empty and can still write', () => {
    const path = file()
    writeFileSync(path, '{')
    const s = new SecretStore(path, reverse)
    expect(s.has('a')).toBe(false)
    s.set('a', 'v')
    expect(new SecretStore(path, reverse).get('a')).toBe('v')
  })

  it('refuses to store when secure storage is unavailable', () => {
    const s = new SecretStore(file(), { ...reverse, available: () => false })
    expect(() => s.set('a', 'v')).toThrow('Secure storage is not available on this system')
    expect(s.has('a')).toBe(false)
  })

  it('gives undefined when an entry does not decrypt', () => {
    const path = file()
    new SecretStore(path, reverse).set('a', 'v')
    const broken: Cipher = { ...reverse, decrypt: () => { throw new Error('bad') } }
    expect(new SecretStore(path, broken).get('a')).toBeUndefined()
    expect(new SecretStore(path, broken).has('a')).toBe(false)
  })
})
