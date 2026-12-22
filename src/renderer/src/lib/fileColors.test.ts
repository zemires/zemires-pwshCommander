// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { Entry, PcColorRule } from '@shared/protocol'
import { cleanStyle, compileColors, FileStyler, mergeStyle, rulesStyle } from './fileColors'
import type { KeyContext } from './scope'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 20)
const file = (n: string, more: Partial<Entry> = {}): Entry => ({ n, d: false, s: 100, m: NOW - DAY, a: 'a', ...more })
const dir = (n: string, more: Partial<Entry> = {}): Entry => ({ n, d: true, s: -1, m: NOW - DAY, a: '', ...more })
const rule = (r: Partial<PcColorRule>): PcColorRule => ({ pattern: [], target: 'all', style: {}, ...r })
const ctx = { provider: 'FileSystem', path: 'C:\\work' }
const styleOf = (rules: PcColorRule[], e: Entry, c: KeyContext = ctx) => cleanStyle(rulesStyle(compileColors(rules), e, c, NOW))

describe('fileColors', () => {
  it('matches extensions and wildcards, case-insensitively', () => {
    const rules = [rule({ pattern: ['*.ps1', '*.PSM1'], style: { c: 'blue' } }), rule({ pattern: ['README*'], style: { b: true } })]
    expect(styleOf(rules, file('a.PS1'))).toEqual({ c: 'blue' })
    expect(styleOf(rules, file('m.psm1'))).toEqual({ c: 'blue' })
    expect(styleOf(rules, file('readme.md'))).toEqual({ b: true })
    expect(styleOf(rules, file('.ps1x'))).toBeUndefined()
    // "*.ps1" needs a name before the extension.
    expect(styleOf(rules, file('.ps1'))).toBeUndefined()
    expect(styleOf([rule({ pattern: ['*.tar.gz'], style: { c: 'red' } })], file('x.tar.gz'))).toEqual({ c: 'red' })
  })

  it('checks folders, files, attributes, size and age', () => {
    expect(styleOf([rule({ target: 'dir', style: { c: 'blue' } })], dir('src'))).toEqual({ c: 'blue' })
    expect(styleOf([rule({ target: 'dir', style: { c: 'blue' } })], file('a'))).toBeUndefined()
    expect(styleOf([rule({ target: 'file', style: { c: 'blue' } })], dir('a'))).toBeUndefined()
    expect(styleOf([rule({ attr: 'hs', style: { d: true } })], file('a', { a: 'h' }))).toBeUndefined()
    expect(styleOf([rule({ attr: 'hs', style: { d: true } })], file('a', { a: 'hsa' }))).toEqual({ d: true })
    expect(styleOf([rule({ larger: 1000, style: { c: 'red' } })], file('a', { s: 2000 }))).toEqual({ c: 'red' })
    expect(styleOf([rule({ larger: 1000, style: { c: 'red' } })], dir('a'))).toBeUndefined()
    expect(styleOf([rule({ smaller: 1000, style: { c: 'red' } })], file('a', { s: 2000 }))).toBeUndefined()
    expect(styleOf([rule({ older: 30 * DAY, style: { d: true } })], file('a', { m: NOW - 40 * DAY }))).toEqual({ d: true })
    expect(styleOf([rule({ older: 30 * DAY, style: { d: true } })], file('a'))).toBeUndefined()
    expect(styleOf([rule({ newer: 2 * DAY, style: { b: true } })], file('a'))).toEqual({ b: true })
    // An unknown time matches no age.
    expect(styleOf([rule({ newer: 2 * DAY, style: { b: true } })], file('a', { m: 0 }))).toBeUndefined()
  })

  it('stacks rules property by property, later wins, and resets', () => {
    const rules = [
      rule({ attr: 'h', style: { d: true } }),
      rule({ pattern: ['*.ps1'], style: { c: 'blue', b: true } }),
      rule({ pattern: ['test*'], style: { b: false } }),
    ]
    expect(styleOf(rules, file('a.ps1', { a: 'h' }))).toEqual({ c: 'blue', b: true, d: true })
    expect(styleOf(rules, file('test.ps1'))).toEqual({ c: 'blue' })
    expect(styleOf([...rules, rule({ pattern: ['*.ps1'], style: { c: 'default' } })], file('a.ps1'))).toEqual({ b: true })
  })

  it('lets a scoped rule win over a later unscoped one, only where it applies', () => {
    const rules = [
      rule({ pattern: ['*.bicep'], style: { c: 'purple' }, scope: { provider: [], path: ['D:\\infra\\*'] } }),
      rule({ pattern: ['*.bicep'], style: { c: 'green' } }),
    ]
    expect(styleOf(rules, file('a.bicep'))).toEqual({ c: 'green' })
    expect(styleOf(rules, file('a.bicep'), { provider: 'FileSystem', path: 'D:\\infra\\net' })).toEqual({ c: 'purple' })
    const tagged = [rule({ style: { i: true }, scope: { provider: [], path: [], tag: ['git'] } })]
    expect(styleOf(tagged, file('a'))).toBeUndefined()
    expect(styleOf(tagged, file('a'), { ...ctx, tags: ['git'] })).toEqual({ i: true })
  })

  it('merges and cleans styles', () => {
    expect(mergeStyle({ c: 'red', b: true }, { c: 'blue', i: true })).toEqual({ c: 'blue', b: true, i: true })
    expect(mergeStyle(undefined, { c: 'red' })).toEqual({ c: 'red' })
    expect(cleanStyle({ c: 'default', b: false })).toBeUndefined()
  })

  it('lays script styles over the rules and memoizes per entry', () => {
    const styler = new FileStyler(compileColors([rule({ pattern: ['*.cs'], style: { c: 'blue', b: true } })]))
    const e = file('a.cs', { st: { c: 'orange' } })
    const st = styler.styleOf(e, ctx)
    expect(st).toEqual({ c: 'orange', b: true })
    expect(styler.styleOf(e, ctx)).toBe(st)
    const none = new FileStyler(compileColors([]))
    expect(none.styleOf(file('a'), ctx)).toBeUndefined()
    const scripted = file('b', { st: { c: 'red', d: false } })
    expect(none.styleOf(scripted, ctx)).toEqual({ c: 'red' })
    expect(none.styleOf(scripted, ctx)).toBe(none.styleOf(scripted, ctx))
  })
})
