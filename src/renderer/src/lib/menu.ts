// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The item context menu: which of keys.ps1's Add-PcMenuItem entries apply to the clicked items.
import type { Entry, PcMenuItem } from '@shared/protocol'
import { splitExt } from './entries'
import { isScoped, type KeyContext, scopeMatches } from './scope'

/** An entry of the menu, or a submenu (-Menu): its title and the entries in it. */
export interface MenuNode extends PcMenuItem {
  children?: PcMenuItem[]
}

function matches(def: PcMenuItem, e: Entry): boolean {
  if (def.target === 'dir') return e.d
  if (def.target === 'file' && e.d) return false
  if (def.ext && def.ext.length > 0) return def.ext.includes(splitExt(e)[1].toLowerCase())
  return true
}

/** Without leading, trailing or doubled separators. */
function tidy<T extends { separator?: boolean }>(list: T[]): T[] {
  const out: T[] = []
  for (const d of list) {
    if (d.separator && (out.length === 0 || out[out.length - 1].separator)) continue
    out.push(d)
  }
  while (out.length > 0 && out[out.length - 1].separator) out.pop()
  return out
}

/**
 * Tags the context lacks that entries for these folders need (#327): the clicked folders may have them themselves, as
 * a repository's root does in a folder that is in no repository. None unless every target is a folder.
 */
export function missingTags(defs: PcMenuItem[], targets: Entry[], ctx: KeyContext): string[] {
  if (targets.length === 0 || !targets.every((t) => t.d)) return []
  const have = new Set((ctx.tags ?? []).map((t) => t.toLowerCase()))
  const out = new Set<string>()
  for (const d of defs) {
    if (d.separator || !d.scope?.tag?.length || !targets.every((t) => matches(d, t))) continue
    if (!scopeMatches({ ...d.scope, tag: [] }, ctx)) continue
    for (const t of d.scope.tag) if (!have.has(t.toLowerCase())) out.add(t.toLowerCase())
  }
  return [...out]
}

/**
 * Entries that apply to every target, without leading, trailing or doubled separators. Entries with -Menu go into
 * a submenu of that title, shown where its first applying entry is; a submenu with no applying entries is left out.
 * No targets (empty folder, "..") = no menu. Scoped entries (-Provider / -Path / -Tag) show only where the context
 * matches (none without a context), and there hide an unscoped entry of the same title (in the same submenu). A
 * scoped separator shows only where its scope matches.
 */
export function menuFor(defs: PcMenuItem[], targets: Entry[], ctx?: KeyContext): MenuNode[] {
  if (targets.length === 0) return []
  const scoped = (d: PcMenuItem): boolean => isScoped(d.scope)
  const applies = (d: PcMenuItem): boolean => !scoped(d) || (!!ctx && scopeMatches(d.scope, ctx))
  const key = (d: PcMenuItem): string => `${(d.menu ?? '').toLowerCase()}\t${(d.title ?? '').toLowerCase()}`
  const replaced = new Set(defs.filter((d) => !d.separator && scoped(d) && applies(d)).map(key))
  const top: MenuNode[] = []
  const groups = new Map<string, MenuNode & { children: PcMenuItem[] }>()
  for (const d of defs) {
    if (!applies(d)) continue
    if (!d.separator && !scoped(d) && replaced.has(key(d))) continue
    if (!d.separator && !targets.every((t) => matches(d, t))) continue
    if (!d.menu) {
      top.push(d)
      continue
    }
    const name = d.menu.toLowerCase()
    let group = groups.get(name)
    if (!group) {
      // A submenu starts at its first real entry; separators before it do not open it.
      if (d.separator) continue
      group = { title: d.menu, children: [] }
      groups.set(name, group)
      top.push(group)
    }
    group.children.push(d)
  }
  for (const g of groups.values()) g.children = tidy(g.children)
  return tidy(top)
}
