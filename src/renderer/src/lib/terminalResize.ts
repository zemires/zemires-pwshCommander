// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/**
 * Terminal resizing (as VS Code does): rows follow the window at once (cheap: no reflow); a change of
 * columns reflows the whole scrollback, so with a long buffer it waits until the size has stopped changing
 * for `COLS_DEBOUNCE_MS`. (The bundled ConPTY sends nothing on a resize, so pwsh hears of every size.)
 */
export const COLS_DEBOUNCE_MS = 100
/** Up to this many buffer lines, columns change at once too. */
export const REFLOW_LINES = 200

export interface CellSize {
  cols: number
  rows: number
}

/** The size to apply now, and the one to apply once the resizing settles (none if `now` is all). */
export function planResize(cur: CellSize, want: CellSize, bufferLines: number): { now: CellSize; later?: CellSize } {
  if (want.cols === cur.cols || bufferLines <= REFLOW_LINES) return { now: want }
  return { now: { cols: cur.cols, rows: want.rows }, later: want }
}
