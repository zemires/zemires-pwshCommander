// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The F3 viewer's zoom (#169): a slider in the bar, Ctrl+wheel over the content.
import { useEffect, useRef } from 'react'
import { clampZoom, stepZoom, ZOOM_MAX, ZOOM_MIN, zoomLabel } from './lib/zoom'

/**
 * The bar's zoom: a slider (25–400%) and its value, a button back to 100% (images: to "Fit"). `value` null is
 * an image fitted to the view; `fit` offers that.
 */
export function ZoomControl({
  value,
  onChange,
  fit = false,
}: {
  value: number | null
  onChange: (z: number | null) => void
  fit?: boolean
}): React.JSX.Element {
  const shown = value ?? 1
  return (
    <div className="viewer-zoom" title="Zoom (Ctrl+wheel, Ctrl+= / Ctrl+-, Ctrl+0)">
      <input
        type="range"
        className="viewer-zoom-slider"
        aria-label="Zoom"
        tabIndex={-1}
        min={ZOOM_MIN * 100}
        max={ZOOM_MAX * 100}
        step={5}
        value={Math.round(shown * 100)}
        onMouseDown={(e) => e.stopPropagation()}
        onChange={(e) => onChange(clampZoom(Number(e.target.value) / 100))}
      />
      <button
        type="button"
        tabIndex={-1}
        className="viewer-zoom-value"
        title={fit ? (value === null ? 'Actual size' : 'Fit to the view') : 'Back to 100%'}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onChange(fit ? (value === null ? 1 : null) : 1)}
      >
        {value === null ? 'Fit' : zoomLabel(value)}
      </button>
    </div>
  )
}

/**
 * Ctrl+wheel over `ref`'s element calls `zoom` with the step after `current()` (the scale shown now; wheel up:
 * in). A native listener, not passive, so the wheel neither scrolls nor zooms the page.
 */
export function useCtrlWheel(ref: React.RefObject<HTMLElement | null>, current: () => number, zoom: (z: number) => void): void {
  // The newest value and setter, read by the one listener (set after each render, not during it).
  const latest = useRef({ current, zoom })
  useEffect(() => {
    latest.current = { current, zoom }
  })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey || e.deltaY === 0) return
      e.preventDefault()
      e.stopPropagation()
      const { current: z, zoom: set } = latest.current
      set(stepZoom(z(), e.deltaY < 0 ? 1 : -1))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [ref])
}
