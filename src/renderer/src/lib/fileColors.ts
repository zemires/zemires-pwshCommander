// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// File colours from Set-PcColor rules (#197, phase 1): compiled once per keys.ps1 load, matched per item in the
// page, so a listing never waits for them. Register-PcColor's script styles (Entry.st, from decorate events) are
// laid over the result.
import type { Entry, FileStyle, PcColorRule } from '@shared/protocol'
import { contextKey, isScoped, type KeyContext, scopeMatches } from './scope'

interface Compiled {
  rule: PcColorRule
  scoped: boolean
  /** Lower-case suffixes (".ps1", ".tar.gz") of `*.x` patterns: a plain endsWith. */
  suffixes: string[]
  /** The other patterns as whole-name RegExps. */
  regexes: RegExp[]
  /** No patterns: every name. */
  anyName: boolean
}

/** Set-PcColor rules ready to match; null when there are none. */
export interface ColorRules {
  list: readonly Compiled[]
}

/** A wildcard (* ?) as a whole-name, case-insensitive RegExp. */
function wildcard(p: string): RegExp {
  const body = [...p].map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')
  return new RegExp(`^${body}$`, 'i')
}

/** Compiles the rules (PcKeysDef.colors); null when there are none, so styling costs nothing. */
export function compileColors(rules: readonly PcColorRule[] | undefined): ColorRules | null {
  if (!rules || rules.length === 0) return null
  const list = rules.map((rule): Compiled => {
    const suffixes: string[] = []
    const regexes: RegExp[] = []
    for (const p of rule.pattern ?? []) {
      const m = /^\*(\.[^*?]+)$/.exec(p)
      if (m) suffixes.push(m[1].toLowerCase())
      else regexes.push(wildcard(p))
    }
    return { rule, scoped: isScoped(rule.scope), suffixes, regexes, anyName: (rule.pattern ?? []).length === 0 }
  })
  return { list }
}

function nameMatches(c: Compiled, name: string): boolean {
  if (c.anyName) return true
  if (c.suffixes.length > 0) {
    const lower = name.toLowerCase()
    if (c.suffixes.some((s) => lower.length > s.length && lower.endsWith(s))) return true
  }
  return c.regexes.some((r) => r.test(name))
}

/** Whether a rule's conditions (not its scope) hold for an item; `now` for the age conditions. */
export function ruleMatches(c: Compiled, e: Entry, now: number): boolean {
  const r = c.rule
  if (r.target === 'dir' ? !e.d : r.target === 'file' ? e.d : false) return false
  if (r.attr && ![...r.attr].every((a) => e.a.includes(a))) return false
  if (r.larger !== undefined && !(e.s >= 0 && e.s > r.larger)) return false
  if (r.smaller !== undefined && !(e.s >= 0 && e.s < r.smaller)) return false
  if (r.older !== undefined && !(e.m > 0 && now - e.m > r.older)) return false
  if (r.newer !== undefined && !(e.m > 0 && now - e.m < r.newer)) return false
  return nameMatches(c, e.n)
}

/** `later` over `base`, property by property (what `later` does not set stays). */
export function mergeStyle(base: FileStyle | undefined, later: FileStyle | undefined): FileStyle | undefined {
  if (!later) return base
  if (!base) return later
  const out: FileStyle = { ...base }
  if (later.c !== undefined) out.c = later.c
  if (later.b !== undefined) out.b = later.b
  if (later.i !== undefined) out.i = later.i
  if (later.d !== undefined) out.d = later.d
  if (later.s !== undefined) out.s = later.s
  return out
}

/** A style without what resets left in it (false, colour `default`); undefined when nothing is left. */
export function cleanStyle(st: FileStyle | undefined): FileStyle | undefined {
  if (!st) return undefined
  const out: FileStyle = {}
  if (st.c && st.c !== 'default') out.c = st.c
  if (st.b) out.b = true
  if (st.i) out.i = true
  if (st.d) out.d = true
  if (st.s) out.s = true
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * The rules' style for an item in a context: the matching unscoped rules in order, then the matching scoped ones
 * (a scoped rule wins over an unscoped one), each over the last, property by property. Not cleaned: a script
 * style may still be laid over it.
 */
export function rulesStyle(rules: ColorRules | null, e: Entry, ctx: KeyContext, now: number): FileStyle | undefined {
  if (!rules) return undefined
  let st: FileStyle | undefined
  for (const pass of [false, true]) {
    for (const c of rules.list) {
      if (c.scoped !== pass) continue
      if (pass && !scopeMatches(c.rule.scope, ctx)) continue
      if (ruleMatches(c, e, now)) st = mergeStyle(st, c.rule.style)
    }
  }
  return st
}

/** How long the age conditions (-OlderThan / -NewerThan) keep the time they compare with. */
const AGE_REFRESH_MS = 10 * 60_000

/**
 * Styles of items, memoized per entry object and context, so memoized rows get the same object: the rules' style
 * with the entry's script style (Entry.st, Register-PcColor) over it. A new keys.ps1 load makes a new styler; a
 * decorate event gives new entry objects. With age conditions the time compared with moves every 10 minutes.
 */
export class FileStyler {
  private readonly caches = new Map<string, WeakMap<Entry, FileStyle | undefined>>()
  private now = Date.now()
  private readonly ages: boolean

  constructor(readonly rules: ColorRules | null) {
    this.ages = !!rules?.list.some((c) => c.rule.older !== undefined || c.rule.newer !== undefined)
  }

  styleOf(e: Entry, ctx: KeyContext): FileStyle | undefined {
    if (!this.rules && !e.st) return undefined
    if (this.ages && Date.now() - this.now > AGE_REFRESH_MS) {
      this.now = Date.now()
      this.caches.clear()
    }
    // Without rules the context does not matter.
    const k = this.rules ? contextKey(ctx) : ''
    let cache = this.caches.get(k)
    if (!cache) {
      // A handful of folders at a time: an old context's cache is dropped once there are many.
      if (this.caches.size > 32) this.caches.clear()
      this.caches.set(k, (cache = new WeakMap()))
    }
    if (cache.has(e)) return cache.get(e)
    const st = cleanStyle(mergeStyle(rulesStyle(this.rules, e, ctx, this.now), e.st))
    cache.set(e, st)
    return st
  }
}
