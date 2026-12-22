// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Zoom in the F3 viewer: text, rendered documents, the hex view and media (#169). Pure.

export const ZOOM_MIN = 0.25
export const ZOOM_MAX = 4

/** The steps Ctrl+wheel and Ctrl+=/Ctrl+- go through. */
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4] as const

export function clampZoom(z: number): number {
  return Number.isFinite(z) ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) : 1
}

/** The next step above (dir 1) or below (-1) `z`; at the ends it stays. */
export function stepZoom(z: number, dir: 1 | -1): number {
  const eps = 0.001
  if (dir > 0) return ZOOM_STEPS.find((s) => s > z + eps) ?? ZOOM_MAX
  return [...ZOOM_STEPS].reverse().find((s) => s < z - eps) ?? ZOOM_MIN
}

/** "100%", "33%". */
export function zoomLabel(z: number): string {
  return `${Math.round(z * 100)}%`
}

/** The zoom key of a keydown: Ctrl+= / Ctrl++ in (1), Ctrl+- out (-1), Ctrl+0 reset (0); null for others. */
export function zoomKey(e: { ctrlKey: boolean; altKey: boolean; metaKey: boolean; key: string; code: string }): 1 | -1 | 0 | null {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null
  if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') return 1
  if (e.key === '-' || e.code === 'NumpadSubtract') return -1
  if (e.key === '0' || e.code === 'Numpad0') return 0
  return null
}
