// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent's read-only tools, the pure part: arguments as the model wrote them → checked values, and the
// results → the plain text the model reads. store/agent.ts runs them. Errors thrown here carry a message
// for the model; the store sends it back as "Error: …".

import type { Capabilities } from '@shared/agent'
import { READ_TOOLS, TOOL_LIMITS } from '@shared/agentTools'
import type { FindArgs, FindHit, FileHead, LastError, Listing, PcCommand, PluginInfo } from '@shared/protocol'
import { formatIsoTime, joinPath } from './entries'

export type ToolArgs =
  | { name: 'get_context' }
  | { name: 'list_dir'; path: string; max: number }
  | { name: 'read_file'; path: string; maxBytes: number }
  | { name: 'find_items'; args: FindArgs }
  | { name: 'dir_size'; path: string }
  | { name: 'read_terminal'; lines: number }
  | { name: 'get_last_error' }
  | { name: 'get_help'; command: string }

const TOOL_NAMES = new Set(READ_TOOLS.map((t) => t.name))

/** An integer within 1..max, the default when missing or not a number. */
function limit(v: unknown, l: { def: number; max: number }): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return l.def
  return Math.min(l.max, Math.max(1, Math.floor(v)))
}

function requiredString(o: Record<string, unknown>, key: string): string {
  const v = o[key]
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${key} is required`)
  return v.trim()
}

function stringList(o: Record<string, unknown>, key: string): string[] | undefined {
  const v = o[key]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`${key} must be an array of strings`)
  return (v as string[]).map((x) => x.trim()).filter(Boolean)
}

const FIND_FLAGS = ['regex', 'textRegex', 'caseSensitive', 'wholeWord', 'notContaining', 'archives', 'files', 'dirs'] as const

/** Checks a tool call's arguments (JSON text); throws an Error whose message is for the model. */
export function parseToolArgs(name: string, json: string): ToolArgs {
  if (!TOOL_NAMES.has(name)) throw new Error(`Unknown tool: ${name}`)
  let raw: unknown
  try {
    raw = json.trim() ? JSON.parse(json) : {}
  } catch {
    throw new Error('Arguments are not valid JSON')
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Arguments must be a JSON object')
  const o = raw as Record<string, unknown>
  switch (name) {
    case 'get_context':
    case 'get_last_error':
      return { name }
    case 'list_dir':
      return { name, path: requiredString(o, 'path'), max: limit(o.max, TOOL_LIMITS.listMax) }
    case 'read_file':
      return { name, path: requiredString(o, 'path'), maxBytes: limit(o.maxBytes, TOOL_LIMITS.readBytes) }
    case 'dir_size':
      return { name, path: requiredString(o, 'path') }
    case 'read_terminal':
      return { name, lines: limit(o.lines, TOOL_LIMITS.terminalLines) }
    case 'get_help':
      return { name, command: requiredString(o, 'command') }
    default: {
      const args: FindArgs = { paths: stringList(o, 'paths') ?? [], max: limit(o.max, TOOL_LIMITS.findMax) }
      const names = stringList(o, 'names')
      if (names?.length) args.names = names
      const exclude = stringList(o, 'exclude')
      if (exclude?.length) args.exclude = exclude
      if (typeof o.text === 'string' && o.text) args.text = o.text
      if (typeof o.depth === 'number' && Number.isFinite(o.depth) && o.depth >= 0) args.depth = Math.floor(o.depth)
      for (const f of FIND_FLAGS) if (o[f] === true) args[f] = true
      return { name: 'find_items', args }
    }
  }
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

function itemLine(name: string, dir: boolean, size: number, time: number, attrs = ''): string {
  const parts = [dir ? 'd' : 'f', name]
  if (!dir && size >= 0) parts.push(`${size} B`)
  if (time) parts.push(formatIsoTime(time))
  // Read-only, hidden, system (archive is the usual case, left out).
  const flags = attrs.replace(/[al]/g, '')
  if (flags) parts.push(`[${flags}]`)
  return parts.join('  ')
}

export function formatListing(l: Listing, max: number): string {
  const dirs = l.items.filter((e) => e.d).sort((a, b) => a.n.localeCompare(b.n))
  const files = l.items.filter((e) => !e.d).sort((a, b) => a.n.localeCompare(b.n))
  const kind = l.archive ? `${l.archiveFormat ?? 'zip'} archive${l.archiveOps?.write === false ? ', read-only' : ''}` : l.provider
  const counts = l.items.length ? `${plural(dirs.length, 'folder')}, ${plural(files.length, 'file')}` : 'empty'
  const errors = l.errors ? ` (${plural(l.errors, 'item')} could not be read)` : ''
  const shown = [...dirs, ...files].slice(0, max)
  const lines = [`${l.path} [${kind}]: ${counts}${errors}`, ...shown.map((e) => itemLine(e.n, e.d, e.s, e.m, e.a))]
  if (l.items.length > shown.length) lines.push(`… and ${l.items.length - shown.length} more`)
  return lines.join('\n')
}

export function formatFileHead(h: FileHead): string {
  const bytes = h.size < 0 ? 'size not known' : `${h.size} bytes`
  if (h.binary || h.text === null) return `${h.path} is a binary file (${bytes}).`
  const cut = h.truncated ? ', only the beginning is shown' : ''
  return `${h.path} (${bytes}${cut})\n\n${h.text}`
}

export function formatFind(r: { items: FindHit[]; more: boolean }): string {
  if (!r.items.length) return 'No items found.'
  const head = `${plural(r.items.length, 'item')}${r.more ? ' (more exist: narrow the search or raise max)' : ''}`
  return [head, ...r.items.map((h) => itemLine(h.p, h.d, h.s, h.m))].join('\n')
}

export function formatLastError(e: LastError | null | undefined): string {
  if (!e) return 'The last command in the terminal did not fail.'
  const fields: [string, string][] = [
    ['Command', e.line],
    ['Error', e.message],
    ['Error id', e.id],
    ['Category', e.category],
    ['Exception', e.type],
  ]
  const lines = fields.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`)
  if (e.position) lines.push(`Position:\n${e.position.trim()}`)
  if (e.stack) lines.push(`Script stack:\n${e.stack.trim()}`)
  return lines.join('\n')
}

/**
 * A path the model gave, as the bridge takes it: drive (C:\), UNC and provider-drive (HKCU:\, Network:\) paths
 * as they are, anything else relative to the active panel's folder ("." is the folder itself).
 */
export function resolveToolPath(path: string, base: string): string {
  const p = path.trim()
  if (!base || /^[A-Za-z][\w.-]*:/.test(p) || /^[\\/]{2}/.test(p)) return p
  return p === '.' ? base : joinPath(base, p)
}

function humanSize(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${Number.isInteger(v) ? v : v.toFixed(1)} ${units[u]}`
}

export function formatDirSize(path: string, r: { size: number; files: number; dirs: number }): string {
  return `${path}: ${r.size} bytes (${humanSize(r.size)}) in ${plural(r.files, 'file')} and ${plural(r.dirs, 'folder')}`
}

/**
 * The capability blocks for the system prompt: the bridge's cmdlet syntax, keys.ps1 commands, UI actions, and the
 * loaded plugins' agent.md (API 1.15), each under a `#### <name> (plugin)` heading with its own headings moved below it.
 */
export function capsFrom(
  cmdlets: string,
  commands: readonly PcCommand[],
  actions: Readonly<Record<string, string>>,
  plugins: readonly Pick<PluginInfo, 'name' | 'status' | 'agent'>[] = [],
): Capabilities {
  const line = (name: string, title?: string | null): string => (title ? `${name} — ${title}` : name)
  // Headings move 4 levels down (at most 6); lines inside code fences (PowerShell comments) stay as they are.
  const demote = (text: string): string => {
    let fence = false
    return text
      .split('\n')
      .map((l) => {
        if (/^\s*(```|~~~)/.test(l)) fence = !fence
        return fence ? l : l.replace(/^(#{1,6})(?=\s)/, (h) => '#'.repeat(Math.min(6, h.length + 4)))
      })
      .join('\n')
  }
  return {
    cmdlets,
    commands: commands.filter((c) => !c.prompt).map((c) => line(c.name, c.title)).join('\n') || '(none)',
    actions: Object.entries(actions).map(([id, title]) => line(id, title)).join('\n') || '(none)',
    plugins: plugins
      .filter((p) => p.status === 'ok' && p.agent?.trim())
      .map((p) => `#### ${p.name} (plugin)\n\n${demote(p.agent!.trim())}`)
      .join('\n\n'),
  }
}