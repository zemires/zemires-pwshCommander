// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Drags over the window from the app's own drop target (src-tauri/src/drop_target.rs, #88): what is under the
// pointer, the effect to answer, the panel's or terminal's feedback (state.dropHover) and, at the drop, the copy.
import type { NativeDrag } from '@shared/drop'
import { EFFECT, effectAllowedOf } from '@shared/drop'
import { type DropHit, dropHoverFor, sameHover } from '../lib/drop'
import { UP } from '../lib/entries'
import type { Store } from './index'
import type { Side } from './types'

/** What is at a point of the page: a panel (and the folder row there) or the active terminal. */
export function dropHitAt(this: Store, x: number, y: number): DropHit {
  const el = document.elementFromPoint(x, y)
  if (!el) return null
  const section = el.closest<HTMLElement>('.panel[data-side]')
  if (section) {
    const side = section.dataset.side as Side
    const p = this.state[side]
    // A list row, or a gallery tile.
    const row = el.closest<HTMLElement>('.row, .tile')
    const i = row ? Number(row.dataset.index) : -1
    const e = p.entries[i]
    return { target: 'panel', side, canDrop: p.provider === 'FileSystem' || p.provider === 'Archive', row: e && e !== UP && e.d ? i : -1 }
  }
  return el.closest('.terminal-xterm:not(.is-hidden)') ? { target: 'terminal' } : null
}

export function onNativeDrag(this: Store, e: NativeDrag): void {
  if (e.pcDrag === 'leave') return this.setDropHover(null)
  const hit = this.dropHitAt(e.x, e.y)
  if (e.pcDrag !== 'drop') {
    const { effect, hover } = dropHoverFor(hit, e.kind, effectAllowedOf(e.effects), e.shift)
    window.pc.answerDrag(effect ? EFFECT[effect] : EFFECT.none)
    return this.setDropHover(hover)
  }
  const hover = this.state.dropHover
  this.setDropHover(null)
  const drop = e.drop
  // Refused, or dropped where nothing takes it (the pointer moved between the last step and the drop).
  if (e.effect === EFFECT.none || !hit) {
    if (drop) window.pc.dropFinish(drop.id, 'none')
    return
  }
  if (hit.target === 'terminal') {
    if (drop) {
      window.pc.dropFinish(drop.id, 'none')
      return this.flash('Attachments have no path on disk: drop them on a panel to save them')
    }
    return this.terminalDrop?.(e.paths)
  }
  if (!hit.canDrop) {
    if (drop) window.pc.dropFinish(drop.id, 'none')
    return
  }
  const into = hit.row >= 0 ? this.state[hit.side].entries[hit.row]?.n : undefined
  // The move the feedback promised (Shift, or a move-only source); virtual files: what the source agreed to.
  const move = drop ? drop.move : hover?.target === 'panel' ? hover.move : e.shift || e.effect === EFFECT.move
  this.dropFiles(hit.side, e.paths, into, move, drop ?? undefined)
}

export function setDropHover(this: Store, hover: Store['state']['dropHover']): void {
  if (!sameHover(this.state.dropHover, hover)) this.set({ dropHover: hover })
}
