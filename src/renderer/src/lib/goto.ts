// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { SearchItem, SearchPlace } from '@shared/ipc'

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

/** The status line: how many files match, and what is still going on. */
export function statusText(s: { total: number; files: number; busy: boolean; started: boolean; text: string }): string {
  const n = (x: number): string => x.toLocaleString('en-US').replace(/,/g, ' ')
  if (!s.started || (s.busy && s.files === 0)) return 'Reading file names…'
  const count = s.text.trim() ? `${n(s.total)} of ${n(s.files)} files` : `${n(s.files)} ${s.files === 1 ? 'file' : 'files'}`
  return s.busy ? `${count}, updating…` : count
}
