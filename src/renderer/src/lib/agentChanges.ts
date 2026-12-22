// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent's changing tools, pure: arguments, the PowerShell each one types, risk tags, the card's state and
// the result sent back to the model. store/agent.ts shows the card and runs it. Unit-tested in
// agentChanges.test.ts.

import * as ps from './ps'
import type { AgentView } from './agent'
import { goesIntoArchive, isInsideArchive } from '@shared/archives'
import { validScriptName } from '@shared/agent'

export const CHANGE_LIMITS = { scriptChars: 20_000, paths: 1000, renames: 200, outputChars: 8000, arguments: 2000, description: 1000 } as const

/** A script to save in the library: its file name (without .ps1) and the line scripts.md lists. */
export interface SaveAs {
  name: string
  description: string
}

export type ChangeArgs =
  | { name: 'run_command'; script: string; explanation: string; saveAs?: SaveAs; arguments?: string }
  | { name: 'save_script'; script: string; saveAs: SaveAs }
  /** script: the saved script's name. */
  | { name: 'run_script'; script: string; arguments: string }
  | { name: 'copy_items' | 'move_items'; paths: string[]; destination: string; force: boolean }
  | { name: 'rename_items'; items: { path: string; newName: string }[] }
  | { name: 'delete_items'; paths: string[]; permanent: boolean }
  | { name: 'new_folder'; path: string }

export type PanelArgs =
  | { name: 'select_items'; paths: string[]; side: 'active' | 'other'; add: boolean }
  | { name: 'navigate'; path: string; side: 'active' | 'other' }

const CHANGE_NAMES = new Set(['run_command', 'copy_items', 'move_items', 'rename_items', 'delete_items', 'new_folder', 'save_script', 'run_script'])
const PANEL_NAMES = new Set(['select_items', 'navigate'])

export const isChangeTool = (name: string): boolean => CHANGE_NAMES.has(name)
export const isPanelTool = (name: string): boolean => PANEL_NAMES.has(name)

/** The arguments as an object (same messages as parseToolArgs). */
export function argsObject(json: string): Record<string, unknown> {
  let v: unknown
  try {
    v = JSON.parse(json || '{}')
  } catch {
    throw new Error('Arguments are not valid JSON')
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('Arguments must be a JSON object')
  return v as Record<string, unknown>
}

/**
 * Characters that show differently from how PowerShell reads them: C0/C1 controls (a script keeps tab and line
 * feed), zero-width characters, bidirectional overrides and isolates, the BOM.
 */
// oxlint-disable-next-line no-control-regex -- matching control characters is the point here
const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/
const HIDDEN_ALL = new RegExp(HIDDEN.source, 'g')
const BREAKS = /[\t\n\r]/

function visible(s: string, key: string, lines = false): string {
  const m = HIDDEN.exec(s) ?? (lines ? null : BREAKS.exec(s))
  if (m) throw new Error(`${key} contains an invisible or control character U+${m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)
  return s
}

function required(o: Record<string, unknown>, key: string): string {
  const v = o[key]
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${key} is required`)
  return visible(v, key)
}

function pathList(o: Record<string, unknown>, key = 'paths'): string[] {
  const v = o[key]
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`${key} must be an array of strings`)
  const list = (v as string[]).filter((x) => x.trim()).map((x) => visible(x, key))
  if (list.length === 0) throw new Error(`${key} must list at least one item`)
  if (list.length > CHANGE_LIMITS.paths) throw new Error(`${key} lists more than ${CHANGE_LIMITS.paths} items`)
  return list
}

const side = (v: unknown): 'active' | 'other' => (v === 'other' ? 'other' : 'active')
const INVALID_NAME = /[\\/:*?"<>|]/

function scriptArg(o: Record<string, unknown>): string {
  const script = normalizeScript(typeof o.script === 'string' ? o.script : '')
  if (!script.trim()) throw new Error('script is required')
  visible(script, 'script', true)
  if (script.length > CHANGE_LIMITS.scriptChars) throw new Error(`script is longer than ${CHANGE_LIMITS.scriptChars} characters`)
  return script
}

function scriptName(v: unknown, key: string): string {
  if (typeof v !== 'string' || !validScriptName(v.trim())) throw new Error(`${key} must be a script name: a letter, then letters, digits, - or _ (Verb-Noun)`)
  return v.trim()
}

function saveAsArg(v: unknown): SaveAs {
  if (typeof v !== 'object' || v === null) throw new Error('saveAs must be an object with name and description')
  const r = v as Record<string, unknown>
  const description = typeof r.description === 'string' ? visible(r.description, 'description', true).replace(/\s+/g, ' ').trim() : ''
  if (description.length > CHANGE_LIMITS.description) throw new Error(`description is longer than ${CHANGE_LIMITS.description} characters`)
  return { name: scriptName(r.name, 'name'), description }
}

function argumentsArg(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') throw new Error('arguments must be a string')
  if (v.length > CHANGE_LIMITS.arguments) throw new Error(`arguments is longer than ${CHANGE_LIMITS.arguments} characters`)
  return visible(v, 'arguments').trim()
}

export function parseChangeArgs(name: string, o: Record<string, unknown>): ChangeArgs {
  switch (name) {
    case 'run_command': {
      const script = scriptArg(o)
      const explanation = typeof o.explanation === 'string' ? o.explanation.replace(HIDDEN_ALL, '').replace(/\s+/g, ' ').trim() : ''
      if (o.saveAs === undefined || o.saveAs === null) return { name, script, explanation }
      return { name, script, explanation, saveAs: saveAsArg(o.saveAs), arguments: argumentsArg(o.arguments) }
    }
    case 'save_script':
      return { name, script: scriptArg(o), saveAs: saveAsArg({ name: o.name, description: o.description }) }
    case 'run_script':
      return { name, script: scriptName(o.name, 'name'), arguments: argumentsArg(o.arguments) }
    case 'copy_items':
    case 'move_items': {
      const paths = pathList(o)
      return { name, paths, destination: required(o, 'destination'), force: o.force === true }
    }
    case 'rename_items': {
      const v = o.items
      if (!Array.isArray(v) || v.length === 0) throw new Error('items must list at least one rename')
      if (v.length > CHANGE_LIMITS.renames) throw new Error(`items lists more than ${CHANGE_LIMITS.renames} renames`)
      const items = v.map((x: unknown) => {
        if (typeof x !== 'object' || x === null) throw new Error('items must be objects with path and newName')
        const r = x as Record<string, unknown>
        const path = required(r, 'path')
        const newName = required(r, 'newName')
        if (INVALID_NAME.test(newName) || newName === '.' || newName === '..') throw new Error(`'${newName}' is not a valid name`)
        return { path, newName }
      })
      return { name, items }
    }
    case 'delete_items':
      return { name, paths: pathList(o), permanent: o.permanent === true }
    case 'new_folder':
      return { name, path: required(o, 'path') }
  }
  throw new Error(`Unknown tool: ${name}`)
}

/** Line ends as PowerShell and the card both read them: CR LF and a lone CR become LF. */
export const normalizeScript = (s: string): string => s.replace(/\r\n?/g, '\n')

/** An edited script: line ends normalized; invisible characters, or a script over the limit, are an error. */
export function checkEdited(s: string): { script: string; error: string | null } {
  const script = normalizeScript(s)
  if (!script.trim()) return { script, error: 'The command is empty.' }
  if (script.length > CHANGE_LIMITS.scriptChars) return { script, error: `The command is longer than ${CHANGE_LIMITS.scriptChars} characters.` }
  try {
    visible(script, 'The command', true)
  } catch (e) {
    return { script, error: `${(e as Error).message}.` }
  }
  return { script, error: null }
}

export function parsePanelArgs(name: string, o: Record<string, unknown>): PanelArgs {
  if (name === 'select_items') return { name, paths: pathList(o), side: side(o.side), add: o.add === true }
  if (name === 'navigate') return { name, path: required(o, 'path'), side: side(o.side) }
  throw new Error(`Unknown tool: ${name}`)
}

/** What a card shows and runs. */
export interface Change {
  title: string
  script: string
  /** The same operation as a background job (Start-PcJob), where there is one. */
  job: string | null
  /** Rename: old name → new name. */
  rows: [string, string][]
  /** A script from the model: parse it (and analyze it) before showing the card. */
  check: boolean
  /** Save the approved script into the library first (save_script, run_command with saveAs). */
  save: (SaveAs & { path: string }) | null
  /** What is typed after saving (the saved file by its full path); null: the script itself, or nothing. */
  runLine: string | null
  /** False for save_script: it only saves. */
  runs: boolean
}

/** The line that runs a saved script: by its full path, with the arguments as written. */
export const scriptInvoke = (path: string, args = ''): string => `& ${ps.q(path)}${args ? ` ${args}` : ''}`

const leaf = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p
/** A file-system path: a drive letter or UNC. Other providers (HKCU:\, Network:\) use the generic cmdlets. */
const isFsPath = (p: string): boolean => /^([A-Za-z]:([\\/]|$)|\\\\)/.test(p)
const itemsText = (paths: string[]): string => (paths.length === 1 ? leaf(paths[0]) : `${paths.length} items`)

export function buildChange(a: ChangeArgs, resolve: (p: string) => string, scriptPath: (name: string) => string = (n) => n): Change {
  const none = { job: null, rows: [] as [string, string][], check: false, save: null, runLine: null, runs: true }
  switch (a.name) {
    case 'run_command': {
      if (!a.saveAs) return { ...none, title: a.explanation || 'Run a command', script: a.script, check: true }
      const path = scriptPath(a.saveAs.name)
      const save = { ...a.saveAs, path }
      return { ...none, title: `Save as ${a.saveAs.name}.ps1 and run`, script: a.script, check: true, save, runLine: scriptInvoke(path, a.arguments) }
    }
    case 'save_script': {
      const save = { ...a.saveAs, path: scriptPath(a.saveAs.name) }
      return { ...none, title: `Save as ${a.saveAs.name}.ps1`, script: a.script, check: true, save, runs: false }
    }
    case 'run_script':
      return { ...none, title: `Run ${a.script}.ps1`, script: scriptInvoke(scriptPath(a.script), a.arguments), check: true }
    case 'copy_items':
    case 'move_items': {
      const full = a.paths.map(resolve)
      const dest = resolve(a.destination)
      const paths = ps.pathsArg([], full, false, Infinity)
      const move = a.name === 'move_items'
      const title = `${move ? 'Move' : 'Copy'} ${itemsText(full)} to ${dest}`
      if (full.some(isInsideArchive) || goesIntoArchive(full, dest)) return { ...none, title, script: ps.archiveCopyCmd(paths, dest, move, a.force) }
      const fs = [...full, dest].every(isFsPath)
      const script = move ? ps.moveCmd(paths, dest, a.force, fs) : ps.copyCmd(paths, dest, a.force, fs)
      return { ...none, title, script, job: fs ? ps.jobCmd(move ? 'Move' : 'Copy', paths, dest, a.force) : null }
    }
    case 'rename_items': {
      const lines = a.items.map(({ path, newName }) => {
        const full = resolve(path)
        return isInsideArchive(full) ? ps.archiveRenameCmd(full, newName) : ps.renameCmd(full, newName)
      })
      const rows = a.items.map(({ path, newName }): [string, string] => [leaf(path), newName])
      const title = a.items.length === 1 ? `Rename ${rows[0][0]} to ${rows[0][1]}` : `Rename ${a.items.length} items`
      return { ...none, title, script: lines.join('\n'), rows }
    }
    case 'delete_items': {
      const full = a.paths.map(resolve)
      const paths = ps.pathsArg([], full, false, Infinity)
      if (full.some(isInsideArchive)) return { ...none, title: `Delete ${itemsText(full)} permanently (in the archive)`, script: ps.archiveRemoveCmd(paths) }
      const fs = full.every(isFsPath)
      const permanent = a.permanent || !fs
      const title = `Delete ${itemsText(full)} ${permanent ? 'permanently' : '(to the Recycle Bin)'}`
      return { ...none, title, script: ps.deleteCmd(paths, permanent, fs), job: fs ? ps.jobCmd(permanent ? 'Delete' : 'Recycle', paths) : null }
    }
    case 'new_folder': {
      const full = resolve(a.path)
      return { ...none, title: `Create folder ${full}`, script: isInsideArchive(full) ? ps.archiveMkdirCmd(full) : ps.mkdirCmd(full) }
    }
  }
}

const norm = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

function insideAny(path: string, dirs: string[]): boolean {
  const p = norm(path)
  return dirs.some((d) => {
    const n = norm(d)
    return n !== '' && (p === n || p.startsWith(`${n}\\`) || p.startsWith(`${n}/`))
  })
}

/**
 * Warnings shown on a card (not blocking): it deletes, forces, deletes recursively, runs as administrator, or
 * names an absolute file-system path outside both panels' folders.
 */
export function riskTags(script: string, panelDirs: string[]): string[] {
  const tags: string[] = []
  const deletes = /\bRemove-[A-Za-z]|\bStart-PcJob\s+(Delete|Recycle)\b/i.test(script)
  if (deletes) tags.push('deletes')
  if (/(^|\s)-Fo(r|rc|rce)?(?![\w-])/i.test(script)) tags.push('force')
  if (deletes && /(^|\s)-Recurse\b/i.test(script)) tags.push('recursive')
  if (/\bInvoke-PcAdmin\b/i.test(script)) tags.push('admin')
  const paths: string[] = []
  const rest = script.replace(/'((?:[^'‘’‚‛]|['‘’‚‛]{2})*)'|"([^"]*)"/g, (_m, single: string | undefined, double: string | undefined) => {
    paths.push(single !== undefined ? single.replace(/(['‘’‚‛])\1/g, '$1') : (double ?? ''))
    return ' '
  })
  for (const m of rest.matchAll(/(?:^|[\s,(=])((?:[A-Za-z]:[\\/]|\\\\)[^\s,;|)'"]*)/g)) paths.push(m[1])
  // The user's profile folders and environment paths are outside the panels too ($env:APPDATA, ~\Documents).
  const elsewhere = /\$env:/i.test(rest) || paths.some((p) => /^~([\\/]|$)/.test(p)) || /(^|[\s,(=])~[\\/]/.test(rest)
  if (elsewhere || paths.some((p) => /^([A-Za-z]:[\\/]|\\\\)/.test(p) && !insideAny(p, panelDirs))) tags.push('outside panels')
  return tags
}

/** What the model learns after the card ran. */
export function formatRunResult(r: { script: string; success: boolean; denied: boolean; output: string | null; edited: boolean }): string {
  const lines: string[] = []
  if (r.edited) lines.push('The user edited the command before running it:', r.script)
  lines.push(r.success ? 'The command succeeded.' : 'The command failed.')
  if (r.denied) lines.push('Access was denied: it needs administrator rights (Invoke-PcAdmin, on a new card).')
  const out = r.output?.trimEnd()
  if (r.output === null) lines.push('Terminal output: (not available)')
  else if (!out) lines.push('Terminal output: (none)')
  else if (out.length > CHANGE_LIMITS.outputChars) lines.push(`Terminal output (the last ${CHANGE_LIMITS.outputChars} characters):`, `…${out.slice(-CHANGE_LIMITS.outputChars)}`)
  else lines.push('Terminal output:', out)
  return lines.join('\n')
}

export type CardStatus = 'checking' | 'pending' | 'editing' | 'running' | 'ran' | 'failed' | 'declined' | 'cancelled'

/** A changing tool call waiting for, or past, the user's decision. Lives on the tool's transcript entry. */
export interface Card {
  title: string
  script: string
  rows: [string, string][]
  tags: string[]
  /** Analyzer warnings, as "line N: message (rule)". */
  warnings: string[]
  /** Problems of an edited script (parse errors): Run stays disabled until they are fixed. */
  errors: string[]
  job: string | null
  /** The script must pass checkScript (run_command, and any edit). */
  check: boolean
  status: CardStatus
  /** Why it was declined, or how it ended. */
  note?: string
  /** The user's edited text (kept while it is checked, and when the edit is reopened). */
  draft?: string
  /** The session and folder it was prepared for: a run_command runs only there (relative paths, $sel). */
  session: number
  where: string
  /** Why Run did not run it now (another folder or session); checked again at each Run. */
  blocked?: string
  /** The approved script is saved into the library first: where, and whether it replaces a saved one. */
  save?: { name: string; path: string; replaces: boolean }
  /** Typed after saving: the saved file by its full path. */
  runLine?: string
  /** save_script: it only saves, nothing runs. */
  saveOnly?: boolean
  /** run_script: the saved script's text, so the user sees what runs. */
  body?: string
}

function withCard(v: AgentView, callId: string, f: (c: Card | undefined) => Card | undefined): AgentView {
  const i = v.entries.findLastIndex((e) => e.callId === callId)
  if (i < 0) return v
  const card = f(v.entries[i].card)
  if (!card) return v
  const entries = v.entries.slice()
  entries[i] = { ...entries[i], card }
  return { ...v, entries }
}

export const addCard = (v: AgentView, callId: string, card: Card): AgentView => withCard(v, callId, () => card)

export const settleCard = (v: AgentView, callId: string, patch: Partial<Card>): AgentView =>
  withCard(v, callId, (c) => (c ? { ...c, ...patch } : undefined))

/** Every card still waiting (or being checked or edited) becomes cancelled: Stop, /clear, a new chat. */
export function cancelCards(v: AgentView): AgentView {
  let changed = false
  const entries = v.entries.map((e) => {
    if (e.card && (e.card.status === 'pending' || e.card.status === 'editing' || e.card.status === 'checking')) {
      // A cancelled card keeps the text that was shown, not an unchecked edit.
      changed = true
      return { ...e, card: { ...e.card, status: 'cancelled' as const } }
    }
    return e
  })
  return changed ? { ...v, entries } : v
}

/** An issue from checkScript as a line for the card or the model. */
export const issueText = (i: { line: number; column: number; message: string; rule?: string }): string =>
  `line ${i.line}: ${i.message}${i.rule ? ` (${i.rule})` : ''}`

/** Two tag lists as one, in order, without repeats. */
export const mergeTags = (a: string[], b: readonly string[] = []): string[] => [...new Set([...a, ...b])]
