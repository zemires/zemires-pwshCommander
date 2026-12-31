// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useState } from 'react'
import { commandLabel, STRIP_AFTER_MS, stripShown, stripText } from './lib/busy'
import { store } from './store'
import type { SessionInfo } from './store/types'

/** The active terminal's running command, top right: what runs, for how long, and what waits for it (lib/busy.ts stripShown). */
export function BusyStrip({ s, place }: { s: SessionInfo; place: string }): React.JSX.Element | null {
  const [now, setNow] = useState(Date.now)
  const shown = stripShown(s, now)
  useEffect(() => {
    if (!s.busy) return
    const tick = (): void => setNow(Date.now())
    if (!shown) {
      const t = setTimeout(tick, Math.max(0, s.busySince + STRIP_AFTER_MS - Date.now()))
      return () => clearTimeout(t)
    }
    tick()
    const t = setInterval(tick, 1000)
    return () => clearInterval(t)
  }, [s.busy, s.busySince, shown])
  if (!shown) return null
  const since = stripText(s, now)
  return (
    <div
      className={`term-busy-strip${place}`}
      // The keyboard stays where it is.
      onMouseDown={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {since !== null && (
        <>
          <code title={s.command}>{commandLabel(s.command)}</code>
          <span>· {since}</span>
          <button tabIndex={-1} title="New PowerShell session" onClick={() => void store.newSession()}>
            New tab
          </button>
          <button tabIndex={-1} title="Stop the command (Ctrl+C)" onClick={() => store.stopCommand(s.id)}>
            Stop
          </button>
        </>
      )}
      {s.waiting > 0 && (
        <>
          <span>{s.waiting} waiting</span>
          <button tabIndex={-1} title="Do not run what waits" aria-label="Do not run what waits" onClick={() => store.dropWaiting(s.id)}>
            ×
          </button>
        </>
      )}
    </div>
  )
}
