// The item context menu: which of keys.ps1's Add-PcMenuItem entries apply to the clicked items.
import type { Entry, PcMenuItem } from '@shared/protocol'
import { splitExt } from './entries'
import { type KeyContext, scopeMatches } from './scope'

function matches(def: PcMenuItem, e: Entry): boolean {
  if (def.target === 'dir') return e.d
  if (def.target === 'file' && e.d) return false
  if (def.ext && def.ext.length > 0) return def.ext.includes(splitExt(e)[1].toLowerCase())
  return true
}

/**
 * Entries that apply to every target, without leading, trailing or doubled separators.
 * No targets (empty folder, "..") = no menu. Scoped entries (-Provider / -Path) show only where the context
 * matches (none without a context), and there hide an unscoped entry of the same title.
 */
export function menuFor(defs: PcMenuItem[], targets: Entry[], ctx?: KeyContext): PcMenuItem[] {
  if (targets.length === 0) return []
  const scoped = (d: PcMenuItem): boolean => !!d.scope && (d.scope.provider.length > 0 || d.scope.path.length > 0)
  const applies = (d: PcMenuItem): boolean => !scoped(d) || (!!ctx && scopeMatches(d.scope, ctx))
  const replaced = new Set(defs.filter((d) => !d.separator && scoped(d) && applies(d)).map((d) => (d.title ?? '').toLowerCase()))
  const out: PcMenuItem[] = []
  for (const d of defs) {
    if (!d.separator && (!applies(d) || (!scoped(d) && replaced.has((d.title ?? '').toLowerCase())))) continue
    if (d.separator) {
      if (out.length > 0 && !out[out.length - 1].separator) out.push(d)
      continue
    }
    if (targets.every((t) => matches(d, t))) out.push(d)
  }
  while (out.length > 0 && out[out.length - 1].separator) out.pop()
  return out
}
