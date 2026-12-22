// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { ProgressBar } from '@shared/protocol'
import { store } from './store'
import { useStore } from './useStore'
import { formatDuration } from './lib/jobs'

/** At most this many bars; deeper nesting beyond it is summarised. */
const MAX = 6

/**
 * Progress of the command running in the terminal (Write-Progress, Invoke-WebRequest, Copy-Item...),
 * stacked bottom right. Bars disappear when completed, and all of them when the prompt returns. The app's
 * messages (`store.flash`) show under them as a toast, gone after a few seconds or on a click.
 */
export function ProgressStack(): React.JSX.Element | null {
  const bars = useStore((s) => s.progress)
  const message = useStore((s) => s.message)
  if (bars.length === 0 && !message) return null
  const shown = bars.slice(0, MAX)
  return (
    <div className="progress-stack" role="status" aria-live="polite">
      {shown.map((b) => (
        <ProgressCard key={b.key} bar={b} />
      ))}
      {bars.length > MAX && <div className="progress-more">+{bars.length - MAX} more</div>}
      {message && (
        <div className="toast" key={message} title="Click to close" onMouseDown={(e) => e.preventDefault()} onClick={() => store.set({ message: null })}>
          {message}
        </div>
      )}
    </div>
  )
}

function ProgressCard({ bar: b }: { bar: ProgressBar }): React.JSX.Element {
  const known = b.percent >= 0
  const pct = Math.min(100, Math.max(0, b.percent))
  return (
    <div className="progress-card" style={{ marginLeft: Math.min(b.depth, 3) * 14 }}>
      <div className="progress-line">
        <span className="progress-activity">{b.activity}</span>
        {known && <span className="progress-pct">{pct}%</span>}
      </div>
      {b.status && <div className="progress-status">{b.status}</div>}
      <div className={`progress-bar${known ? '' : ' is-indeterminate'}`}>
        <span style={known ? { width: `${pct}%` } : undefined} />
      </div>
      {(b.operation || b.seconds >= 0) && (
        <div className="progress-meta">
          <span className="progress-op">{b.operation}</span>
          {b.seconds >= 0 && <span>{formatDuration(b.seconds * 1000)} left</span>}
        </div>
      )}
    </div>
  )
}
