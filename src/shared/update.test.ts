import { describe, expect, it } from 'vitest'
import { resolveFeedUrl, updateText } from './update'

const yml = 'provider: generic\nurl: https://public.zemires.io/pwshCommander-releases/win-x64\nupdaterCacheDirName: x\n'

describe('automatic updates', () => {
  it('reads the feed URL from app-update.yml, PWSHCMD_UPDATE_URL first', () => {
    expect(resolveFeedUrl({}, yml)).toBe('https://public.zemires.io/pwshCommander-releases/win-x64')
    expect(resolveFeedUrl({}, "url: 'https://x.example/feed/'\n")).toBe('https://x.example/feed')
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://127.0.0.1:8123/feed' }, yml)).toBe('http://127.0.0.1:8123/feed')
    expect(resolveFeedUrl({}, undefined)).toBeUndefined()
  })

  it('accepts only https, or http on loopback', () => {
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://evil.example/feed' }, undefined)).toBeUndefined()
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'file:///C:/feed' }, undefined)).toBeUndefined()
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'not a url' }, undefined)).toBeUndefined()
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://localhost:9/f' }, undefined)).toBe('http://localhost:9/f')
  })

  it('describes the state in one line', () => {
    expect(updateText({ status: 'ready', version: '0.2.0' })).toBe('Version 0.2.0 is ready: restart to install it.')
    expect(updateText({ status: 'downloading', version: '0.2.0', percent: 40 })).toBe('Downloading version 0.2.0… 40%')
  })
})
