// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { METHOD_NAMES, store } from './index'

// The store's modules, read as text: every `export function name(this: Store, …)` is a method of the store.
const files = import.meta.glob<string>(['./*.ts', '!./*.test.ts', '!./index.ts', '!./core.ts', '!./types.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
})
const sources = Object.values(files)
const declared = sources.flatMap((t) => [...t.matchAll(/^export (?:async )?function (\w+)(?:<[^>]*>)?\(\s*this: Store\b/gm)].map((m) => m[1]))

describe('store', () => {
  it('has every module function declared with this: Store as a method, and nothing else', () => {
    expect(declared.length).toBeGreaterThan(150)
    // An extra name: a module exports a function without `this: Store`; list it in NOT_METHODS (store/index.ts).
    expect([...METHOD_NAMES].sort(), 'store methods vs `export function x(this: Store`').toEqual([...declared].sort())
  })

  it('calls the module functions themselves', () => {
    const s = store as unknown as Record<string, unknown>
    for (const name of METHOD_NAMES) expect(typeof s[name], name).toBe('function')
    expect(Object.keys(store.actions).length).toBeGreaterThan(100)
  })
})
