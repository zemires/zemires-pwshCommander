import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config'
import { createTauriApi } from './tauri'

describe('tauri window.pc stub', () => {
  it('gives store.init() defaults', async () => {
    const pc = createTauriApi()
    expect(await pc.getConfig()).toEqual(DEFAULT_CONFIG)
    expect((await pc.lastPaths()).left).toBe('')
    expect((await pc.start(80, 24)).id).toBe(1)
  })

  it('rejects members that are not ported, warning once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pc = createTauriApi()
    await expect(pc.about()).rejects.toThrow('tauri: about not ported')
    await expect(pc.about()).rejects.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('stubs subscriptions, void members and pathForFile without throwing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pc = createTauriApi()
    const off = pc.onPtyData(() => {})
    expect(typeof off).toBe('function')
    off()
    expect(pc.ptyWrite(1, 'x')).toBeUndefined()
    expect(pc.pathForFile({} as File)).toBe('')
  })
})
