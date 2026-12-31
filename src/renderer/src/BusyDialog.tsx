// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef, useState } from 'react'
import { accelOf, handleAccel, Mn } from './Accel'
import { commandLabel, elapsed, idleTab } from './lib/busy'
import { tabTitle } from './lib/sessions'
import { store } from './store'
import type { BusyAnswer, BusyAsk } from './store/types'
import { useStore } from './useStore'

/** An action was started while a command runs in the terminal (store/busy.ts): where or when does it run? */
export function BusyDialog({ ask }: { ask: BusyAsk }): React.JSX.Element {
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [ask])
  const sessions = useStore((s) => s.sessions)
  const running = sessions.find((s) => s.id === ask.session)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const idle = idleTab(sessions, ask.session)
  // The folder's name says which tab; a & in it is no accelerator.
  const tab = idle ? `Run in &tab "${commandLabel(tabTitle(idle, store.home).split(/[\\/]/).filter(Boolean).at(-1) ?? 'pwsh', 24).replaceAll('&', '&&')}"` : 'Run in new &tab'
  const buttons: { answer: BusyAnswer; label: string }[] = [
    ...(ask.tabs ? [{ answer: 'tab' as const, label: tab }] : []),
    { answer: 'later', label: 'Run when &finished' },
    { answer: 'stop', label: '&Stop command and run' },
    { answer: 'cancel', label: 'Cancel' },
  ]
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          store.answerBusy(ask, 'cancel')
        } else handleAccel(e)
      }}
    >
      <p className="dialog-message">
        <code>{commandLabel(running?.command ?? '')}</code> has been running for {elapsed(now - (running?.busySince || now))}.
      </p>
      {ask.stopFailed && <p className="dialog-message">The command did not stop. It may be asking something in the terminal.</p>}
      <pre className="dialog-detail">{ask.script}</pre>
      <div className="dialog-actions">
        {buttons.map((b, i) => (
          <button
            key={b.answer}
            ref={i === 0 ? first : undefined}
            className={`btn ${i === 0 ? 'btn-primary' : ''}`}
            data-accel={accelOf(b.label)}
            onClick={() => store.answerBusy(ask, b.answer)}
          >
            <Mn>{b.label}</Mn>
          </button>
        ))}
      </div>
    </div>
  )
}
