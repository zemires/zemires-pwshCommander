// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { Entry, PcMenuItem } from '@shared/protocol'
import { UP } from './entries'
import { menuFor } from './menu'
import { viewedEntryIn, viewerMenuNodes, viewerRunKind } from './viewerMenu'

const file = (n: string): Entry => ({ n, d: false, s: 10, m: 0, a: '' })
const dir = (n: string): Entry => ({ n, d: true, s: -1, m: 0, a: '' })

describe('viewedEntryIn', () => {
  const entries = [UP, dir('Photos'), file('a.jpg'), file('B.png')]
  it('finds the viewed file in the panel folder, any case', () => {
    expect(viewedEntryIn(entries, 'D:\\pics', 'D:\\pics\\a.jpg')).toBe(entries[2])
    expect(viewedEntryIn(entries, 'D:\\pics\\', 'd:\\PICS\\b.png')).toBe(entries[3])
  })
  it('is null for another folder, a folder or ".."', () => {
    expect(viewedEntryIn(entries, 'D:\\other', 'D:\\pics\\a.jpg')).toBeNull()
    expect(viewedEntryIn(entries, 'D:\\pics', 'D:\\pics\\Photos')).toBeNull()
    expect(viewedEntryIn(entries, 'D:\\pics', 'D:\\pics\\..')).toBeNull()
    expect(viewedEntryIn(entries, 'D:\\pics', 'D:\\pics\\c.gif')).toBeNull()
  })
})

describe('viewerMenuNodes', () => {
  // The default menu's start, a plugin's block and its submenu (as menuFor builds them).
  const defs: PcMenuItem[] = [
    { title: 'Open', action: 'open' },
    { title: 'View', action: 'view', target: 'file' },
    { separator: true },
    { title: 'Copy', action: 'copy' },
    { title: 'New folder…', action: 'mkdir' },
    { separator: true },
    { title: '90° right', action: 'media-rotate-right', menu: 'Rotate', ext: ['jpg'] },
    { title: 'Remove metadata', action: 'media-strip', ext: ['jpg'] },
  ]
  const titles = (nodes: ReturnType<typeof viewerMenuNodes>): string[] => nodes.map((n) => (n.separator ? '-' : `${n.title}${n.children ? ' ▸' : ''}`))

  it('leaves out View and New folder and keeps the rest, submenus included', () => {
    expect(titles(viewerMenuNodes(menuFor(defs, [file('a.jpg')])))).toEqual(['Open', '-', 'Copy', '-', 'Rotate ▸', 'Remove metadata'])
  })
  it('drops separators left at the ends or doubled', () => {
    const nodes = viewerMenuNodes([{ title: 'View', action: 'view' }, { separator: true }, { title: 'Copy', action: 'copy' }, { separator: true }, { separator: true }])
    expect(titles(nodes)).toEqual(['Copy'])
    expect(viewerMenuNodes([{ title: 'View', action: 'view' }])).toEqual([])
  })
})

describe('viewerRunKind', () => {
  it('UI actions run as from the panel', () => {
    expect(viewerRunKind(undefined)).toBe('action')
    expect(viewerRunKind({ action: 'copy' })).toBe('action')
  })
  it('a prompt goes to the agent', () => {
    expect(viewerRunKind({ prompt: 'About the selected items: ', edit: true })).toBe('prompt')
  })
  it('typed PowerShell keeps the viewer; quiet or terminal-focused PowerShell leaves it', () => {
    expect(viewerRunKind({ script: 'Set-MediaOrientation $selPaths -Rotate 90 -ReplaceOriginal' })).toBe('stay')
    expect(viewerRunKind({ script: 'Show-MediaDialog Convert', silent: true })).toBe('leave')
    expect(viewerRunKind({ script: 'vim $selPaths', terminal: true })).toBe('leave')
  })
})
