// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { NativeDrag } from '@shared/drop'
import { createNativeDrops, type WebviewMessaging } from './nativeDrops'

function fakeWebview(): { webview: WebviewMessaging; posted: unknown[]; send: (data: unknown) => void } {
  const posted: unknown[] = []
  let listener: ((ev: { data: unknown }) => void) | undefined
  return {
    posted,
    send: (data) => listener?.({ data }),
    webview: {
      postMessage: (m) => posted.push(m),
      addEventListener: (_type, l) => {
        listener = l
      },
    },
  }
}

describe('createNativeDrops', () => {
  it('passes drag messages on and ignores other messages', () => {
    const w = fakeWebview()
    const drops = createNativeDrops(w.webview)
    const seen: NativeDrag[] = []
    drops.onDrag((e) => seen.push(e))
    w.send({ pcDrag: 'enter', x: 1, y: 2, shift: false, effects: 3, kind: 'files' })
    w.send({ pcPaths: 1, paths: [] })
    w.send({ pcDrag: 'leave' })
    expect(seen.map((e) => e.pcDrag)).toEqual(['enter', 'leave'])
  })

  it('sends an answer only when it changes, and again for each new drag', () => {
    const w = fakeWebview()
    const drops = createNativeDrops(w.webview)
    drops.answerDrag(1)
    drops.answerDrag(1)
    drops.answerDrag(2)
    drops.answerDrag(9)
    expect(w.posted).toEqual(['pcDropEffect:1', 'pcDropEffect:2', 'pcDropEffect:0'])
    // Rust starts each drag refused: the same answer goes again.
    w.send({ pcDrag: 'enter', x: 1, y: 2, effects: 3 })
    drops.answerDrag(0)
    expect(w.posted.at(-1)).toBe('pcDropEffect:0')
    expect(w.posted).toHaveLength(4)
  })

  it('does nothing outside WebView2', () => {
    const drops = createNativeDrops(undefined)
    expect(() => drops.answerDrag(1)).not.toThrow()
  })
})
