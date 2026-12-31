// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent skill for writing plugins (skills/pwshcommander-plugins, scripts/skill.ts): how docs/plugins.md is split
// into its references, and what the built skill holds.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSkill, manifestOf, SECTIONS, SKILL_NAME, splitReference, type SkillManifest } from '../scripts/skill'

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

  const references = [...files].filter(([f]) => f.startsWith('references/'))
  const skill = (): string => files.get('SKILL.md')!.toString()

  it('has frontmatter every agent accepts (agentskills.io/specification)', () => {
    const [, fm] = /^---\n([\s\S]*?)\n---\n/.exec(skill())!
    const f = Object.fromEntries(fm.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]))
    expect(Object.keys(f).sort()).toEqual(['compatibility', 'description', 'license', 'name'])
    expect(f.name).toBe(SKILL_NAME)
    expect(f.license).toBe('MIT-0')
    expect(f.description.length).toBeLessThanOrEqual(1024)
    expect(f.compatibility.length).toBeLessThanOrEqual(500)
    // Plain YAML scalars: ": " or " #" in one would end it or change its meaning.
    for (const v of Object.values(f)) expect(v).not.toMatch(/: | #|^["'[{>|*&!%@`]/)
  })

  it('has short instructions', () => {
    expect(skill().split('\n').length).toBeLessThan(500)
  })

  it('links from SKILL.md to every reference, and only to files it has', () => {
    const links = [...skill().matchAll(/\]\(([^)#]+)[^)]*\)/g)].map((m) => m[1]).filter((l) => !l.startsWith('http'))
    for (const l of links) expect([...files.keys()].some((f) => f === l || f.startsWith(`${l.replace(/\/$/, '')}/`)), l).toBe(true)
    for (const [f] of references) expect(links, f).toContain(f)
  })

  it('names in SKILL.md only commands the references document', () => {
    const text = references.map(([, d]) => d.toString()).join('\n')
    const names = [...skill().matchAll(/\b[A-Z][a-z]+-Pc[A-Za-z]+\b/g)].map((m) => m[0])
    expect(names).toContain('Register-PcDrive')
    for (const n of names) expect(text, n).toMatch(new RegExp(`\\b${n}\\b`))
  })

  it('names every shipped plugin in SKILL.md', () => {
    const part = /## Already in the app\n([\s\S]*?)\n## /.exec(skill())![1]
    const shipped = Object.keys(SECTIONS).filter((t) => t.startsWith('Shipped: ')).map((t) => t.slice(9))
    expect(shipped).toContain('Media')
    for (const n of shipped) expect(part, n).toMatch(new RegExp(`\\b${n}\\b`))
  })

  it('quotes the paths of the check command: profiles and folders have spaces', () => {
    expect(skill()).toMatch(/pwsh -NoProfile -File "[^"\n]+\/scripts\/Test-Plugin\.ps1" "[^"\n]+"/)
  })

  it('is MIT-0, as are the sample plugins', () => {
    for (const f of ['skills/pwshcommander-plugins/LICENSE', 'docs/plugin-sample/LICENSE'])
      expect(readFileSync(join(root, f), 'utf8'), f).toMatch(/^MIT No Attribution\s+Copyright 2026 zemires GmbH/)
  })
})
