// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { filterRows, hotlistIcon, hotlistRows, inHotlist, PROVIDER_FOLDERS, termRank, toggleHotlist } from './hotlist'
import { TOOLBAR_ICONS } from './toolbar'

describe('hotlist', () => {
  it('toggles a folder in and out, whatever its spelling', () => {
    expect(toggleHotlist(['C:\\a'], 'D:\\b')).toEqual({ list: ['C:\\a', 'D:\\b'], added: true })
    expect(toggleHotlist(['C:\\a', 'D:\\b'], 'd:\\B\\')).toEqual({ list: ['C:\\a'], added: false })
    expect(inHotlist(['C:\\Users\\Me'], 'c:\\users\\me\\')).toBe(true)
    expect(inHotlist([], 'C:\\')).toBe(false)
  })

  it('gives icons by name, characters as they are, else the folder icon', () => {
    expect(hotlistIcon('cloud')).toEqual({ path: TOOLBAR_ICONS.cloud })
    expect(hotlistIcon('Cloud')).toEqual({ path: TOOLBAR_ICONS.cloud })
    expect(hotlistIcon('★')).toEqual({ glyph: '★' })
    expect(hotlistIcon('nope')).toEqual({ path: TOOLBAR_ICONS.folder })
    expect(hotlistIcon(null)).toEqual({ path: TOOLBAR_ICONS.folder })
  })

  it('lists the user, the plugin entries, then the common folders by group', () => {
    const rows = hotlistRows({
      user: ['C:\\work'],
      plugins: [
        { title: 'Logs', path: 'C:\\logs', icon: 'fileText' },
        { title: 'Repos', script: 'gci', icon: 'git' },
        { title: 'Broken', script: 'throw' },
      ],
      dynamic: [{ items: [{ path: 'C:\\r\\a', name: 'a', icon: null }, { path: 'C:\\r\\b', name: null, icon: 'star' }], error: null }, { items: [], error: 'boom' }],
      folders: [
        { group: 'Folders', name: 'Documents', path: 'C:\\Users\\me\\Documents', icon: 'fileText' },
        { group: 'Source', name: 'C:\\src', path: 'C:\\src', icon: 'git' },
      ],
      common: true,
    })
    expect(rows.map((r) => `${r.kind}:${r.label}${r.kind === 'path' && r.detail ? ` (${r.detail})` : ''}`)).toEqual([
      'path:C:\\work',
      'heading:Shortcuts',
      'path:Logs (C:\\logs)',
      'heading:Repos',
      'path:a (C:\\r\\a)',
      'path:C:\\r\\b',
      'heading:Broken',
      'note:Error: boom',
      'heading:Folders',
      'path:Documents (C:\\Users\\me\\Documents)',
      'heading:Source',
      'path:C:\\src',
      'heading:Providers',
      ...PROVIDER_FOLDERS.map((f) => `path:${f.name}${f.name === f.path ? '' : ` (${f.path})`}`),
    ])
    const b = rows.find((r) => r.kind === 'path' && r.path === 'C:\\r\\b')
    expect(b?.kind === 'path' && b.icon).toEqual({ path: TOOLBAR_ICONS.star })
    // The entry's own icon when an item has none.
    const a = rows.find((r) => r.kind === 'path' && r.path === 'C:\\r\\a')
    expect(a?.kind === 'path' && a.icon).toEqual({ path: TOOLBAR_ICONS.git })
  })

  it('shows loading notes, and no common folders when they are off', () => {
    const rows = hotlistRows({ user: [], plugins: [{ title: 'Repos', script: 'gci' }], dynamic: [null], folders: null, common: false })
    expect(rows).toEqual([
      { kind: 'heading', label: 'Repos' },
      { kind: 'note', label: 'Loading…' },
    ])
    // Common on but the folders not known yet: the provider jump points still show.
    const later = hotlistRows({ user: [], plugins: [], dynamic: [], folders: null, common: true })
    expect(later[0]).toEqual({ kind: 'heading', label: 'Providers' })
  })

  it('ranks prefix, word start, substring, path, then letters in order', () => {
    expect(termRank('down', 'Downloads')).toBe(0)
    expect(termRank('drive', 'OneDrive - zemires')).toBe(2)
    expect(termRank('zem', 'OneDrive - zemires')).toBe(1)
    expect(termRank('users', 'Documents', 'C:\\Users\\me\\Documents')).toBe(3)
    expect(termRank('dl', 'Downloads')).toBe(4)
    expect(termRank('od', 'OneDrive')).toBe(4)
    expect(termRank('xyz', 'Downloads', 'C:\\Downloads')).toBe(-1)
  })

  it('filters rows best first, every term matching, without headings and notes', () => {
    const rows = [
      { label: 'Folders', heading: true },
      { label: 'Documents', detail: 'C:\\Users\\me\\OneDrive\\Documents' },
      { label: 'Downloads', detail: 'C:\\Users\\me\\Downloads' },
      { label: 'Loading…', note: true },
      { label: 'OneDrive', detail: 'C:\\Users\\me\\OneDrive' },
      { label: 'Desktop', detail: 'C:\\Users\\me\\OneDrive\\Desktop' },
    ]
    expect(filterRows(rows, '')).toEqual(rows)
    expect(filterRows(rows, 'd').map((r) => r.label)).toEqual(['Documents', 'Downloads', 'Desktop', 'OneDrive'])
    expect(filterRows(rows, 'dl').map((r) => r.label)).toEqual(['Downloads'])
    expect(filterRows(rows, 'onedrive').map((r) => r.label)).toEqual(['OneDrive', 'Documents', 'Desktop'])
    expect(filterRows(rows, 'onedrive desk').map((r) => r.label)).toEqual(['Desktop'])
    expect(filterRows(rows, 'loading')).toEqual([])
  })
})
