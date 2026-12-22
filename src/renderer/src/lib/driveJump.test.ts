// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { jumpBack, jumpKey, jumpKeys, jumpMatches, jumpTarget, type JumpTarget } from './driveJump'

const t = (name: string, provider = 'FileSystem'): JumpTarget => jumpTarget({ name, provider })
// As the drive menu lists them: disks, plugin drives, the others.
const menu: JumpTarget[] = [
  t('C'),
  t('E'),
  t('H'),
  t('OneDrive'),
  t('Az', 'PcScript'),
  t('AzS3', 'PcScript'),
  t('Alias', 'Alias'),
  t('Cert', 'Certificate'),
  t('Env', 'Environment'),
  t('Function', 'Function'),
  t('HKCU', 'Registry'),
  t('HKLM', 'Registry'),
]
const at = (name: string): number => menu.findIndex((m) => m.name === name)

describe('drive menu jump', () => {
  it('takes one-letter FileSystem drives as disks', () => {
    expect(t('C').disk).toBe(true)
    expect(t('OneDrive').disk).toBe(false)
    expect(t('A', 'PcScript').disk).toBe(false)
  })

  it('opens a disk at once on its plain letter', () => {
    expect(jumpKey(menu, '', 'c', false)).toEqual({ typed: '', open: at('C'), cursor: at('C') })
    expect(jumpKey(menu, '', 'E', false).open).toBe(at('E'))
  })

  it('narrows by name when no disk has the letter, and opens the one match left', () => {
    const a = jumpKey(menu, '', 'a', false)
    expect(a).toEqual({ typed: 'a', open: null, cursor: at('Az') })
    expect(jumpKey(menu, a.typed, 'l', false).open).toBe(at('Alias'))
    expect(jumpKey(menu, '', 'f', false).open).toBe(at('Function'))
  })

  it('ends a name with a colon', () => {
    const az = jumpKey(menu, 'a', 'z', false)
    expect(az).toEqual({ typed: 'az', open: null, cursor: at('Az') })
    expect(jumpKey(menu, 'az', ':', true).open).toBe(at('Az'))
    expect(jumpKey(menu, 'az', 's', false).open).toBe(at('AzS3'))
  })

  it('starts a name with Shift, past the disk of that letter', () => {
    expect(jumpKey(menu, '', 'C', true).open).toBe(at('Cert'))
    expect(jumpKey(menu, '', 'E', true).open).toBe(at('Env'))
    const h = jumpKey(menu, '', 'H', true)
    expect(h).toEqual({ typed: 'h', open: null, cursor: at('HKCU') })
    expect(jumpKey(menu, 'hk', 'l', false).open).toBe(at('HKLM'))
  })

  it('matches no disk while typing, and ignores a key that matches nothing', () => {
    expect(jumpMatches(menu, 'c')).toEqual([at('Cert')])
    expect(jumpKey(menu, 'a', 'q', false)).toEqual({ typed: 'a', open: null, cursor: null })
    expect(jumpKey(menu, '', 'x', false)).toEqual({ typed: '', open: null, cursor: null })
  })

  it('goes back a letter', () => {
    expect(jumpBack(menu, 'az')).toEqual({ typed: 'a', open: null, cursor: at('Az') })
    expect(jumpBack(menu, 'a')).toEqual({ typed: '', open: null, cursor: null })
  })

  it('shows the shortest keys for each drive', () => {
    const keys = Object.fromEntries(menu.map((m, i) => [m.name, jumpKeys(menu)[i]]))
    expect(keys).toEqual({
      C: 'c',
      E: 'e',
      H: 'h',
      OneDrive: 'o',
      Az: 'az:',
      AzS3: 'azs',
      Alias: 'al',
      Cert: '⇧c',
      Env: '⇧e',
      Function: 'f',
      HKCU: '⇧hkc',
      HKLM: '⇧hkl',
    })
  })

  it('every hint opens its drive', () => {
    const keys = jumpKeys(menu)
    menu.forEach((m, i) => {
      let typed = ''
      let opened: number | null = null
      const shift = keys[i].startsWith('⇧')
      for (const [n, ch] of [...keys[i].replace('⇧', '')].entries()) {
        const r = jumpKey(menu, typed, ch, shift && n === 0)
        typed = r.typed
        opened = r.open
      }
      expect(opened, m.name).toBe(i)
    })
  })

  it('leaves rows with no target alone', () => {
    expect(jumpKeys([undefined, t('C')])).toEqual(['', 'c'])
  })
})
