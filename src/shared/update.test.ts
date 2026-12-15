import { describe, expect, it } from 'vitest'
import { resolveFeedUrl, shouldAskUpdate, updateText } from './update'

const yml = 'provider: generic\nurl: https://public.zemires.io/pwshCommander-releases/win-x64\nupdaterCacheDirName: x\n'
const shippedUrl = 'https://public.zemires.io/pwshCommander-releases/win-x64'

describe('automatic updates', () => {
  it('reads the feed URL from app-update.yml, PWSHCMD_UPDATE_URL first', () => {
    expect(resolveFeedUrl({}, yml, true)).toBe(shippedUrl)
    expect(resolveFeedUrl({}, "url: 'https://x.example/feed/'\n", true)).toBe('https://x.example/feed')
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://127.0.0.1:8123/feed' }, yml, true)).toBe('http://127.0.0.1:8123/feed')
    expect(resolveFeedUrl({}, undefined, true)).toBeUndefined()
  })

  it('accepts only https, or http on loopback', () => {
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://evil.example/feed' }, undefined, false)).toBeUndefined()
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'file:///C:/feed' }, undefined, false)).toBeUndefined()
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'not a url' }, undefined, false)).toBeUndefined()
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://localhost:9/f' }, undefined, false)).toBe('http://localhost:9/f')
  })

  it('unpackaged, honours any https override', () => {
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'https://mirror.example/feed' }, undefined, false)).toBe('https://mirror.example/feed')
  })

  it('packaged, ignores an override that is not loopback and keeps the shipped feed', () => {
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'https://mirror.example/feed' }, yml, true)).toBe(shippedUrl)
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://evil.example/feed' }, yml, true)).toBe(shippedUrl)
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'not a url' }, yml, true)).toBe(shippedUrl)
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'https://mirror.example/feed' }, undefined, true)).toBeUndefined()
    expect(resolveFeedUrl({ PWSHCMD_UPDATE_URL: 'http://[::1]:8123/feed' }, yml, true)).toBe('http://[::1]:8123/feed')
  })

  it('describes the state in one line', () => {
    expect(updateText({ status: 'ready', version: '0.2.0' })).toBe('Version 0.2.0 is ready: restart to install it.')
    expect(updateText({ status: 'downloading', version: '0.2.0', percent: 40 })).toBe('Downloading version 0.2.0… 40%')
    expect(updateText({ status: 'available', version: '0.2.0' })).toBe('Version 0.2.0 is available.')
  })

  it('asks about a new version unless it was skipped or deferred, except on a manual check', () => {
    const none = { manual: false, skipped: '', deferred: '' }
    expect(shouldAskUpdate('0.3.0', none)).toBe(true)
    expect(shouldAskUpdate('0.3.0', { ...none, skipped: '0.3.0' })).toBe(false)
    expect(shouldAskUpdate('0.3.1', { ...none, skipped: '0.3.0' })).toBe(true)
    expect(shouldAskUpdate('0.3.0', { ...none, deferred: '0.3.0' })).toBe(false)
    expect(shouldAskUpdate('0.3.0', { manual: true, skipped: '0.3.0', deferred: '0.3.0' })).toBe(true)
  })
})
