// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent skill for writing plugins (skills/pwshcommander-plugins, scripts/skill.ts): how docs/plugins.md is split
// into its references, and what the built skill holds.
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSkill, manifestOf, splitReference, type SkillManifest } from '../scripts/skill'

const root = resolve(import.meta.dirname, '..')

describe('splitting the plugin documentation', () => {
  const doc =
    '# T\nintro\n\n## A\na [b](#b-x) [s](#shipped-s) [h](plugin-sample/Hashes) `[c](#nowhere)`\n\n```md\n## not a heading\n[d](#nowhere)\n```\n\n### B: x\nb\n\n## Shipped: S\ns\n'
  const map = { A: 'a.md', 'B: x': 'b.md', 'Shipped: S': null }

  it('goes by heading; children inherit, fences do not count', () => {
    const r = splitReference(doc, map)
    expect([...r.keys()].sort()).toEqual(['a.md', 'b.md'])
    expect(r.get('a.md')).toContain('## not a heading')
    expect(r.get('a.md')).not.toContain('intro')
    expect(r.get('a.md')).not.toContain('### B: x')
    expect(splitReference(doc, { A: 'a.md', 'Shipped: S': null }).get('a.md')).toContain('### B: x')
  })

  it('rewrites links, but not in code', () => {
    const a = splitReference(doc, map).get('a.md')
    expect(a).toContain('[b](b.md#b-x) s [h](../assets/samples/Hashes) `[c](#nowhere)`')
    expect(a).toContain('[d](#nowhere)')
  })

  it('stops at an unknown heading, a stale entry, a dead anchor and any other relative link', () => {
    expect(() => splitReference(doc, { A: 'a.md' })).toThrow('Shipped: S')
    expect(() => splitReference(doc, { 'Shipped: S': null })).toThrow('A')
    expect(() => splitReference(doc, { ...map, Gone: 'a.md' })).toThrow('Gone')
    expect(() => splitReference(`${doc}\n## A2\n[x](#nowhere)\n`, { ...map, A2: 'a.md' })).toThrow('#nowhere')
    expect(() => splitReference('## A\n[x](../README.md)\n', { A: 'a.md' })).toThrow('../README.md')
  })
})

describe('the built skill', () => {
  const files = buildSkill(root)

  it('has a digest that depends on the content only', () => {
    const digest = (o: Record<string, string>): string => manifestOf(new Map(Object.entries(o).map(([k, v]) => [k, Buffer.from(v)]))).digest
    expect(digest({ 'a.md': 'x', 'b.md': 'y' })).toBe(digest({ 'b.md': 'y', 'a.md': 'x' }))
    expect(digest({ 'a.md': 'x' })).not.toBe(digest({ 'a.md': 'z' }))
    expect(digest({ 'a.md': 'x' })).not.toBe(digest({ 'b.md': 'x' }))
    // A checkout with CRLF (core.autocrlf) gives the same files as one with LF.
    for (const [name, data] of files) expect(data.includes('\r'), name).toBe(false)
  })

  it('holds the references and the samples', () => {
    expect([...files.keys()].filter((f) => f.startsWith('references/'))).toHaveLength(10)
    expect(files.get('references/drives.md')!.toString()).toContain('Register-PcDrive')
    expect(files.has('assets/samples/Hashes/plugin.psd1')).toBe(true)
    for (const [name, data] of files) expect(/^#+ Shipped:/m.test(data.toString()), name).toBe(false)
    const m = JSON.parse(files.get('skill.json')!.toString()) as SkillManifest
    expect(Object.keys(m.files).sort()).toEqual([...files.keys()].filter((f) => f !== 'skill.json').sort())
  })
})
