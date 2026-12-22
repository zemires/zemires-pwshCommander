// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { PanelHistory } from '@shared/ipc'
import { samePath } from './entries'

/**
 * A panel's folder history, as a browser's: Alt+Left goes back, Alt+Right forward, and a folder opened
 * after going back drops the forward part. Kept in session.json across restarts.
 */

export const HISTORY_LIMIT = 50

export const emptyHistory = (): PanelHistory => ({ paths: [], index: -1 })

/** After a folder was opened by navigating (not by back/forward): it becomes the newest entry. */
export function visit(h: PanelHistory, path: string): PanelHistory {
  if (!path) return h
  const cur = h.paths[h.index]
  if (cur !== undefined && samePath(cur, path)) {
    return cur === path ? h : { paths: h.paths.map((p, i) => (i === h.index ? path : p)), index: h.index }
  }
  const kept = [...h.paths.slice(0, h.index + 1), path]
  const drop = Math.max(0, kept.length - HISTORY_LIMIT)
  return { paths: kept.slice(drop), index: kept.length - 1 - drop }
}

/** After back/forward or the history menu opened entry index (listed as path, which may differ in case). */
export function moveTo(h: PanelHistory, index: number, path: string): PanelHistory {
  if (index < 0 || index >= h.paths.length) return visit(h, path)
  return { paths: h.paths.map((p, i) => (i === index ? path : p)), index }
}

/** The entry delta steps away from the current one (-1 back, +1 forward), or null at either end. */
export function stepIndex(h: PanelHistory, delta: number): number | null {
  const i = h.index + delta
  return h.index >= 0 && i >= 0 && i < h.paths.length ? i : null
}

/** Drops an entry that no longer lists (the current one stays). */
export function without(h: PanelHistory, index: number): PanelHistory {
  if (index === h.index || index < 0 || index >= h.paths.length) return h
  return { paths: h.paths.filter((_, i) => i !== index), index: index < h.index ? h.index - 1 : h.index }
}

/**
 * The item to put the cursor on when going from `from` to `to`: going up to a folder that contains
 * `from` focuses the child it came out of, as Backspace does.
 */
export function focusAfter(from: string, to: string): string | undefined {
  const base = to.replace(/[\\/]+$/, '')
  if (!base || from.length <= base.length + 1) return undefined
  const sep = from[base.length]
  if ((sep !== '\\' && sep !== '/') || !samePath(from.slice(0, base.length), base)) return undefined
  return from.slice(base.length + 1).split(/[\\/]/)[0] || undefined
}

/** The history menu's entries, newest first. */
export function historyEntries(h: PanelHistory): { path: string; index: number; current: boolean }[] {
  return h.paths.map((path, index) => ({ path, index, current: index === h.index })).reverse()
}
