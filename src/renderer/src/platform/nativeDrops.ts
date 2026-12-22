// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Drops in the Tauri build come from the app's own OLE drop target (src-tauri/src/drop_target.rs, #88), not from
// WebView2: Rust posts each step of a drag as a web message ({pcDrag, …}, src/shared/drop.ts) and the page answers
// with the string `pcDropEffect:<bits>` (a string: wry's message handler, registered first, fails on an object, and
// WebView2 then calls no later handler).

import { parseNativeDrag, type NativeDrag } from '@shared/drop'

/** The part of `window.chrome.webview` this needs. */
export interface WebviewMessaging {
  postMessage(message: unknown): void
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void
}

/** window.pc.onDrag and answerDrag over WebView2's messaging (none outside WebView2). */
export function createNativeDrops(webview: WebviewMessaging | undefined): {
  onDrag: (cb: (e: NativeDrag) => void) => void
  answerDrag: (effect: number) => void
} {
  const listeners = new Set<(e: NativeDrag) => void>()
  let last = -1
  webview?.addEventListener('message', (ev) => {
    const e = parseNativeDrag(ev.data)
    if (!e) return
    // Rust starts every drag refused: the first answer of a drag always goes.
    if (e.pcDrag !== 'over') last = -1
    for (const cb of listeners) cb(e)
  })
  return {
    onDrag: (cb) => void listeners.add(cb),
    answerDrag: (effect) => {
      const bits = Number.isInteger(effect) && effect >= 0 && effect <= 7 ? effect : 0
      // Each step of a drag asks again: only a change goes to Rust, which keeps the last answer.
      if (bits === last) return
      last = bits
      webview?.postMessage(`pcDropEffect:${bits}`)
    },
  }
}
