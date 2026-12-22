// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Scoped keys, commands and menu entries (-Provider / -Path in keys.ps1 and plugins): where each applies.
import type { PcCommand, PcScope } from '@shared/protocol'

/** Where the keys apply: the active panel's provider and folder, or the list popup's. */
export interface KeyContext {
  provider: string
  path: string
  /** The folder's tags (Register-PcFolderInfo, API 1.7), lower case; -Tag scopes need all of theirs here. */
  tags?: readonly string[]
}

interface ContextSource {
  active: 'left' | 'right'
  left: { provider: string; path: string; tags?: readonly string[] }
  right: { provider: string; path: string; tags?: readonly string[] }
  list: { provider: string; cursor: number; items: readonly { p: string }[] } | null
}

/**
 * The context keys resolve in: the list popup while it is open (its provider, the folder of its cursor item,
 * the active panel's tags), else the active panel, also while the terminal or the agent pane has the focus.
 */
export function keyContextOf(s: ContextSource): KeyContext {
  const tags = s[s.active].tags
  const withTags = tags && tags.length > 0 ? { tags } : {}
  if (s.list) {
    const p = plainPath(s.list.items[s.list.cursor]?.p ?? '')
    const i = p.replace(/\//g, '\\').lastIndexOf('\\')
    // The folder of C:\x.txt or Demo:\a is the drive's root, written with its separator.
    const dir = i < 0 ? '' : p.slice(0, i).endsWith(':') ? p.slice(0, i + 1) : p.slice(0, i)
    return { provider: s.list.provider, path: dir, ...withTags }
  }
  const p = s[s.active]
  return { provider: p.provider, path: p.path, ...withTags }
}

/** Drives a PSPath's provider root goes by in a panel (Registry::HKEY_CURRENT_USER\x → HKCU:\x). */
const PROVIDER_DRIVES: Record<string, (rest: string) => string | null> = {
  registry: (rest) => {
    const m = /^(HKEY_CURRENT_USER|HKEY_LOCAL_MACHINE)(\\.*)?$/i.exec(rest)
    if (!m) return null
    return `${m[1].toUpperCase() === 'HKEY_CURRENT_USER' ? 'HKCU:' : 'HKLM:'}${m[2] ?? '\\'}`
  },
  certificate: (rest) => `Cert:\\${rest}`,
  environment: (rest) => `Env:\\${rest}`,
  alias: (rest) => `Alias:\\${rest}`,
  function: (rest) => `Function:\\${rest}`,
  variable: (rest) => `Variable:\\${rest}`,
}

/**
 * A list item's path as a panel shows it: Show-PcList gives items of providers other than FileSystem, Archive
 * and plugin drives their PSPath (Microsoft.PowerShell.Core\Registry::HKEY_CURRENT_USER\x).
 */
function plainPath(p: string): string {
  const m = /^(?:[\w.]+\\)?(\w+)::(.*)$/.exec(p)
  if (!m) return p
  const rest = m[2].replace(/^\\+/, '')
  return PROVIDER_DRIVES[m[1].toLowerCase()]?.(rest) ?? `${m[1]}::${rest}`
}

/** The context as a string, for memoizing and subscribing. */
export const contextKey = (c: KeyContext): string => `${c.provider}\u0000${c.path}\u0000${(c.tags ?? []).join('|')}`

const norm = (p: string): string => {
  const s = p.replace(/\//g, '\\')
  // Keep the root's separator on "C:\" and "Name:\" only as the bare drive, so "C:\" and "C:" compare equal.
  return s.length > 1 && s.endsWith('\\') && !/^\\\\$/.test(s) ? s.replace(/\\+$/, '') : s
}

/** A PowerShell-like wildcard (* and ?, nothing else) as a whole-string, case-insensitive RegExp. */
function wildcard(pattern: string): RegExp {
  const body = [...norm(pattern)].map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')
  return new RegExp(`^${body}$`, 'i')
}

/** The folder and every folder above it: C:\a\b, C:\a, C:. */
function selfAndAbove(path: string): string[] {
  const out: string[] = []
  let p = norm(path)
  for (;;) {
    out.push(p)
    const i = p.lastIndexOf('\\')
    // Stop at a drive (C:, Name:) or a UNC share (\\server\share).
    if (i <= 0 || /^\\\\[^\\]+\\[^\\]+$/.test(p)) break
    p = p.slice(0, i)
  }
  return out
}

/** Whether an entry of this scope applies in the context. No scope, or empty lists, = everywhere. */
export function scopeMatches(scope: PcScope | null | undefined, ctx: KeyContext): boolean {
  if (!scope) return true
  if (scope.provider.length > 0 && !scope.provider.some((p) => p.toLowerCase() === ctx.provider.toLowerCase())) return false
  if (scope.path.length > 0) {
    const folders = selfAndAbove(ctx.path)
    // A root also as "C:\", "Name:\" or "\\srv\share\", so "C:\*" matches it, as 'C:\' -like 'C:\*' does.
    const root = folders[folders.length - 1]
    if (root && !root.endsWith('\\')) folders.push(`${root}\\`)
    if (!scope.path.some((pat) => folders.some((f) => wildcard(pat).test(f)))) return false
  }
  if (scope.tag && scope.tag.length > 0) {
    const have = new Set((ctx.tags ?? []).map((t) => t.toLowerCase()))
    if (!scope.tag.every((t) => have.has(t.toLowerCase()))) return false
  }
  return true
}

const key = (s: PcScope | null | undefined): string => {
  const tags = s?.tag ?? []
  if (!s || (s.provider.length === 0 && s.path.length === 0 && tags.length === 0)) return ''
  const k = `${s.provider.map((p) => p.toLowerCase()).sort().join('|')}#${s.path.map((p) => norm(p).toLowerCase()).sort().join('|')}`
  return tags.length > 0 ? `${k}#${tags.map((t) => t.toLowerCase()).sort().join('|')}` : k
}

/** The same scope (a later definition replaces or removes an earlier one only within it). */
export function sameScope(a: PcScope | null | undefined, b: PcScope | null | undefined): boolean {
  return key(a) === key(b)
}

/** Whether an entry has a scope at all: a provider, a path or a tag (-Tag alone scopes it too). */
export const isScoped = (s: PcScope | null | undefined): boolean => key(s) !== ''

/** The command a name runs in the context: the last matching scoped one, else the last unscoped one. */
export function commandFor(commands: readonly PcCommand[], name: string, ctx: KeyContext): PcCommand | undefined {
  const lower = name.toLowerCase()
  let plain: PcCommand | undefined
  let scoped: PcCommand | undefined
  for (const c of commands) {
    if (c.name.toLowerCase() !== lower) continue
    if (!isScoped(c.scope)) plain = c
    else if (scopeMatches(c.scope, ctx)) scoped = c
  }
  return scoped ?? plain
}

/** The commands available in the context (the palette), one per name, in definition order. */
export function commandsFor(commands: readonly PcCommand[], ctx: KeyContext): PcCommand[] {
  const seen = new Set<string>()
  const out: PcCommand[] = []
  for (const c of commands) {
    const lower = c.name.toLowerCase()
    if (seen.has(lower)) continue
    const chosen = commandFor(commands, c.name, ctx)
    if (!chosen) continue
    seen.add(lower)
    out.push(chosen)
  }
  return out
}
