// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The explain viewer's read tools (#174 PR 5, design §4.1): read_file, list_dir and find_items, only inside the
// explained file's project folder, with a budget of files and bytes per file. Pure; the store runs the requests.

import type { ToolCall, ToolSpec } from '@shared/agent'
import { READ_TOOLS } from '@shared/agentTools'
import type { FindArgs } from '@shared/protocol'
import { parseToolArgs, resolveToolPath } from './agentTools'

const NAMES = ['read_file', 'list_dir', 'find_items']

/** The tools an explain run offers when its describer reads (tools: read). */
export const EXPLAIN_TOOLS: ToolSpec[] = READ_TOOLS.filter((t) => NAMES.includes(t.name))

/** A path with `.` and `..` resolved and `/` as `\`; '' when it climbs above its root. */
export function normalizePath(path: string): string {
  const p = path.replace(/\//g, '\\')
  const unc = p.startsWith('\\\\')
  const parts = p.split('\\')
  const out: string[] = []
  const keep = unc ? 4 : 1 // \\server\share or C:
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i]
    if (i < keep) {
      out.push(s)
      continue
    }
    if (s === '' || s === '.') continue
    if (s === '..') {
      if (out.length <= keep) return ''
      out.pop()
    } else out.push(s)
  }
  return out.join('\\')
}

/** Whether a path is the project folder or inside it (case-insensitive). */
export function insideProject(path: string, project: string): boolean {
  const p = normalizePath(path).toLowerCase()
  const root = normalizePath(project).toLowerCase().replace(/\\+$/, '')
  return !!p && !!root && (p === root || p.startsWith(`${root}\\`))
}

/** What a tool call asks for, checked against the project; a string is the error for the model. */
export type ExplainToolStep =
  | { op: 'read'; path: string; maxBytes: number }
  | { op: 'list'; path: string; max: number }
  | { op: 'find'; args: FindArgs }
  | string

/** Paths relative to the explained file's folder (`base`); everything must stay inside `project`. */
export function explainToolStep(call: ToolCall, base: string, project: string): ExplainToolStep {
  if (!NAMES.includes(call.name)) return `Error: ${call.name} is not available here`
  let a
  try {
    a = parseToolArgs(call.name, call.args)
  } catch (err) {
    return `Error: ${(err as Error).message}`
  }
  const resolve = (p: string): string | null => {
    const full = normalizePath(resolveToolPath(p, base))
    return insideProject(full, project) ? full : null
  }
  const outside = `Error: outside the project (${project})`
  switch (a.name) {
    case 'read_file': {
      const path = resolve(a.path)
      return path ? { op: 'read', path, maxBytes: a.maxBytes } : outside
    }
    case 'list_dir': {
      const path = resolve(a.path)
      return path ? { op: 'list', path, max: a.max } : outside
    }
    case 'find_items': {
      const paths = (a.args.paths.length ? a.args.paths : [project]).map(resolve)
      if (paths.some((p) => p === null)) return outside
      return { op: 'find', args: { ...a.args, paths: paths as string[] } }
    }
    default:
      return `Error: ${call.name} is not available here`
  }
}
