// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Drags over the window, from the app's own OLE drop target (src-tauri/src/drop_target.rs, #88): WebView2 takes no
// drops, so the page gets these messages instead of HTML drag events and answers each enter/over with the effect it
// wants. Pure, unit-tested in drop.test.ts.

/** DROPEFFECT bits. */
export const EFFECT = { none: 0, copy: 1, move: 2, link: 4 } as const

/** Virtual files of a drop (classic Outlook's attachments): kept by the app until `dropFinish`. */
export interface VirtualDrop {
  id: number
  /** The top-level names as the source gave them (the session makes them safe: Drop:\<id>\<name>). */
  names: string[]
  /** The source allows the move to finish after the copy (or allows nothing else). */
  move: boolean
}

export type NativeDrag =
  | { pcDrag: 'enter' | 'over'; x: number; y: number; shift: boolean; effects: number; kind: 'files' | 'virtual' }
  | { pcDrag: 'leave' }
  | {
      pcDrag: 'drop'
      x: number
      y: number
      shift: boolean
      effects: number
      /** The effect the app answered the source with; 0: refused. */
      effect: number
      paths: string[]
      drop: VirtualDrop | null
    }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s !== '') : [])

/** A drop target message, or null for anything else the page receives. */
export function parseNativeDrag(data: unknown): NativeDrag | null {
  if (typeof data !== 'object' || data === null) return null
  const d = data as Record<string, unknown>
  if (d.pcDrag === 'leave') return { pcDrag: 'leave' }
  if (d.pcDrag !== 'enter' && d.pcDrag !== 'over' && d.pcDrag !== 'drop') return null
  const x = num(d.x)
  const y = num(d.y)
  const effects = num(d.effects)
  if (x === null || y === null || effects === null) return null
  const shift = d.shift === true
  if (d.pcDrag !== 'drop') return { pcDrag: d.pcDrag, x, y, shift, effects, kind: d.kind === 'virtual' ? 'virtual' : 'files' }
  const v = d.drop as Record<string, unknown> | null | undefined
  const id = num(v?.id)
  const drop: VirtualDrop | null = v && id !== null && id > 0 ? { id, names: strings(v.names), move: v.move === true } : null
  return { pcDrag: 'drop', x, y, shift, effects, effect: num(d.effect) ?? 0, paths: strings(d.paths), drop }
}

/** The source's allowed effects as HTML's `effectAllowed` (for lib/drop.ts dropEffectFor). */
export function effectAllowedOf(bits: number): string {
  const c = (bits & EFFECT.copy) !== 0
  const m = (bits & EFFECT.move) !== 0
  const l = (bits & EFFECT.link) !== 0
  if (c && m && l) return 'all'
  if (c && m) return 'copyMove'
  if (c && l) return 'copyLink'
  if (m && l) return 'linkMove'
  return c ? 'copy' : m ? 'move' : l ? 'link' : 'none'
}
