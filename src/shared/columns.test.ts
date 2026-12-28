// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { COLUMN_LIMITS, parseColumnLayouts } from './columns'
import { mergeConfig } from './config'
import { configPatch } from './configPatch'

describe('parseColumnLayouts', () => {
  // src-tauri/src/guard.rs has the same cases (column_layouts_are_parsed_as_parse_column_layouts).
  it('keeps what is valid and drops the rest', () => {
    expect(
      parseColumnLayouts({
        FileSystem: [
          { id: 'name', width: 20, hidden: true },
          { id: 'ext', hidden: true, extra: 1 },
          { id: 'size', width: 500 },
          { id: 'time', width: 1 },
          { id: 'attr', width: '9', hidden: 'no' },
          { id: 'size', width: 9 },
          { id: 'plugin:Git', width: 8.5 },
          { id: 'plugin:' },
          { id: 'plugin:a\nb' },
          { id: 'owner' },
          'ext',
          null,
        ],
        Registry: 'wide',
        '': [{ id: 'ext' }],
      }),
    ).toEqual({
      // Name takes the rest of the width and always shows.
      FileSystem: [
        { id: 'name' },
        { id: 'ext', hidden: true },
        { id: 'size', width: 120 },
        { id: 'time', width: 2 },
        { id: 'attr' },
        { id: 'plugin:Git', width: 8.5 },
      ],
    })
    for (const bad of [null, [], 'x', 3]) expect(parseColumnLayouts(bad)).toEqual({})
  })

  it('caps the number of columns and layouts', () => {
    const cols = Array.from({ length: 80 }, (_, i) => ({ id: `plugin:${i}` }))
    expect(parseColumnLayouts({ a: cols }).a).toHaveLength(COLUMN_LIMITS.columns)
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`p${i}`, [{ id: 'ext' }]]))
    expect(Object.keys(parseColumnLayouts(many))).toHaveLength(COLUMN_LIMITS.layouts)
  })

  it('guards config.json both ways', () => {
    expect(mergeConfig({}).columns).toEqual({})
    expect(mergeConfig({ columns: { S3: [{ id: 'ext', width: 5 }, 3] } as never }).columns).toEqual({ S3: [{ id: 'ext', width: 5 }] })
    expect(configPatch({ columns: { S3: [{ id: 'x' }, { id: 'ext' }] } })).toEqual({ columns: { S3: [{ id: 'ext' }] } })
    expect(() => configPatch({ columns: [] })).toThrow()
    // The format view's, with ids of their own.
    const formatColumns = { 'FileSystem|T': [{ id: 'fmt:Length', width: 9 }, { id: 'fmt:' }, { id: 'fmt' }] }
    const kept = { 'FileSystem|T': [{ id: 'fmt:Length', width: 9 }] }
    expect(configPatch({ formatColumns })).toEqual({ formatColumns: kept })
    expect(mergeConfig({ formatColumns }).formatColumns).toEqual(kept)
    expect(() => configPatch({ formatColumns: 1 })).toThrow()
  })
})
