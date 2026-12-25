// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { GitState, SearchItem, SearchPlace } from '@shared/ipc'
import { VIEWER_READ_MAX } from '@shared/media'
import type { FileHead } from '@shared/protocol'
import type { ViewerRequest } from '@shared/viewer'
import { fromBase64 } from './hex'
import { lineStart } from './textRanges'

// Go to file (Ctrl+G), the pure part: when to ask before indexing, and what a result row shows.

const norm = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

/** Whether `path` is `folder` or below it. */
export function isWithin(path: string, folder: string): boolean {
  const [p, f] = [norm(path), norm(folder)]
  return f !== '' && (p === f || p.startsWith(f + '\\'))
}

/**
 * What Ctrl+G indexes: git work trees and cloud folders (names only) without asking; any other folder after a
 * question, unless it is in one agreed to before (then that one, whose index may be open).
 */
export function startPlace(place: SearchPlace, agreed: readonly string[]): { place: SearchPlace; ask: boolean } {
  if (place.kind === 'git' || place.kind === 'cloud') return { place, ask: false }
  const known = agreed.find((r) => isWithin(place.root, r))
  // A repository on a share or at a drive's root keeps its own root.
  if (known !== undefined) return { place: place.git ? place : { ...place, root: known }, ask: false }
  return { place, ask: true }
}

/** The question shown in place of the results. */
export function askText(place: SearchPlace): string {
  if (place.kind === 'network') return 'This folder is on the network: indexing it may take long.'
  if (place.kind === 'drive') return 'This is a whole drive: indexing it may take long.'
  return 'This folder is not in a git repository.'
}

/** A result's full path. */
export function fullPath(root: string, item: SearchItem): string {
  const rel = item.p.replace(/\//g, '\\')
  return root.endsWith('\\') ? root + rel : `${root}\\${rel}`
}

export interface Piece {
  text: string
  hit: boolean
}

/** Shorter texts are in nearly every file, and the engine's index holds no shorter ones. */
export const TEXT_MIN = 3

export interface Asked {
  kind: 'files' | 'text' | 'definitions'
  text: string
  /** `name:120`: the line to open at. */
  line: number | null
}

/** What is typed: `/text` searches in files, `@name` finds where a name is defined, `name:120` finds a file to open at a line, all else file names. */
export function parseAsked(typed: string): Asked {
  if (typed.startsWith('/')) return { kind: 'text', text: typed.slice(1), line: null }
  if (typed.startsWith('@')) return { kind: 'definitions', text: typed.slice(1).trim(), line: null }
  const m = /^(.*?\S):(\d{1,7})(?::\d*)?\s*$/.exec(typed)
  return m && Number(m[2]) > 0 ? { kind: 'files', text: m[1], line: Number(m[2]) } : { kind: 'files', text: typed, line: null }
}

const utf8Length = (c: string): number => {
  const n = c.codePointAt(0) ?? 0
  return n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4
}

/** The file's name and its folder, each in pieces with the matched parts marked (`h`: byte ranges of the UTF-8 path). */
export function resultPieces(item: SearchItem): { name: Piece[]; folder: Piece[] } {
  const name: Piece[] = []
  const folder: Piece[] = []
  const nameAt = item.p.lastIndexOf('/') + 1
  let byte = 0
  let at = 0
  for (const c of item.p) {
    const hit = item.h.some(([from, to]) => byte >= from && byte < to)
    // The slash between folder and name is not shown.
    if (at !== nameAt - 1) {
      const out = at >= nameAt ? name : folder
      const last = out.at(-1)
      const text = c === '/' ? '\\' : c
      if (last && last.hit === hit) last.text += text
      else out.push({ text, hit })
    }
    byte += utf8Length(c)
    at += c.length
  }
  return { name, folder }
}

/** The heading above row `index` of what is suggested without anything typed. */
export function groupTitle(items: readonly SearchItem[], index: number): string | null {
  const w = items[index].w
  if (!w || items[index - 1]?.w === w) return null
  return w === 'opened' ? 'Opened recently' : 'Changed in git'
}

/** A git state on a row: git's letter for it, and its colour as in the panels (the Git plugin's Get-GitStyle). */
export const GIT_MARKS: Record<GitState, { letter: string; color: string }> = {
  conflict: { letter: 'U', color: 'red' },
  untracked: { letter: '?', color: 'green' },
  added: { letter: 'A', color: 'green' },
  renamed: { letter: 'R', color: 'green' },
  modified: { letter: 'M', color: 'orange' },
}

/** A text match's line, in pieces with the matched parts marked. */
export function linePieces(item: SearchItem): Piece[] {
  const out: Piece[] = []
  let byte = 0
  for (const c of item.t ?? '') {
    const hit = item.h.some(([from, to]) => byte >= from && byte < to)
    const last = out.at(-1)
    if (last && last.hit === hit) last.text += c
    else out.push({ text: c, hit })
    byte += utf8Length(c)
  }
  return out
}

/** What the preview reads of a file: a few screens. F3 shows the rest. */
const PREVIEW_BYTES = 128 * 1024
/** Read before a line further down. */
const PREVIEW_BEFORE = 32 * 1024
const PREVIEW_LINES = { before: 300, after: 1000 }

export interface PreviewText {
  head: FileHead
  /** null: not a text file. */
  text: string | null
  /** The number of the first line in `text`. */
  first: number
}

/**
 * The part of a file the preview shows: its start, or the lines around `line` when that is further down. `offset`:
 * where that line starts (bytes), which saves reading all before it.
 */
export async function loadPreview(request: ViewerRequest, path: string, line: number | null, offset: number | null): Promise<PreviewText> {
  const head = await request('read', { path, max: PREVIEW_BYTES })
  if (head.binary || head.text === null) return { head, text: null, first: 1 }
  // With some lines below it, so that the line is not the last one shown, cut off.
  if (line === null || !head.truncated || lineStart(head.text, line + 50) >= 0) return { head, text: head.text, first: 1 }
  if (offset !== null) {
    const from = Math.max(0, offset - PREVIEW_BEFORE)
    const bytes = fromBase64((await request('readRange', { path, offset: from, length: PREVIEW_BYTES })).data)
    const own = offset - from
    // From the start of a line; the line itself when none starts before it.
    const next = bytes.indexOf(10) + 1
    const start = from === 0 ? 0 : next > 0 && next <= own ? next : own
    const above = bytes.subarray(start, own).reduce((n, b) => n + (b === 10 ? 1 : 0), 0)
    return { head, text: new TextDecoder().decode(bytes.subarray(start)), first: line - above }
  }
  const all = (await request('read', { path, max: VIEWER_READ_MAX })).text ?? ''
  const first = Math.max(1, line - PREVIEW_LINES.before)
  const start = lineStart(all, first)
  if (start < 0) return { head, text: head.text, first: 1 }
  const end = lineStart(all, line + PREVIEW_LINES.after)
  return { head, text: all.slice(start, end < 0 ? undefined : end), first }
}

/** Why the list is empty after a search. */
export function emptyText(asked: Asked, more: boolean): string {
  if (asked.kind === 'files') return 'No file matches.'
  const text = asked.kind === 'text'
  if (asked.text.trim().length < TEXT_MIN) return text ? 'Type the text to find in the files.' : 'Type part of the name of a function, class or type.'
  if (more) return 'Not found in the files searched so far. Ctrl+R searches again.'
  // Said here, since nothing else tells why a PowerShell function is not found.
  return text ? 'No file has this text.' : 'No definition has this in its name. PowerShell and some other languages are not covered; /text finds those.'
}

/** The status line: how many files or lines match, and what is still going on. */
export function statusText(s: { total: number; files: number; busy: boolean; started: boolean; more: boolean; text: string }): string {
  const n = (x: number): string => x.toLocaleString('en-US').replace(/,/g, ' ')
  if (!s.started || (s.busy && s.files === 0)) return 'Reading file names…'
  const asked = parseAsked(s.text)
  if (asked.kind !== 'files') {
    const [title, one, many] = asked.kind === 'text' ? ['Text in files', 'match', 'matches'] : ['Definitions', 'definition', 'definitions']
    if (asked.text.trim().length < TEXT_MIN) return `${title}: at least ${TEXT_MIN} letters`
    const found = `${n(s.total)}${s.more ? '+' : ''} ${s.total === 1 && !s.more ? one : many}`
    return s.busy ? `${found}, preparing text search…` : found
  }
  const count = asked.text.trim() ? `${n(s.total)} of ${n(s.files)} files` : `${n(s.files)} ${s.files === 1 ? 'file' : 'files'}`
  return s.busy ? `${count}, updating…` : count
}
