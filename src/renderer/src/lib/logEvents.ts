// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// What the page reports to the app's log (docs/architecture/logging.md). Never a message or other text of the
// user's: Rust (src-tauri/src/applog.rs) also drops whatever does not look like a type name or a place in our scripts.

import type { AgentEvent } from '@shared/agent'
import type { LogEvents } from '@shared/ipc'

/** The places of a stack in our own scripts, as "index-abc.js:12:345", without folders, URLs or function names. */
export function stackFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return []
  const frames: string[] = []
  for (const line of stack.split('\n')) {
    // Only stack lines: an error's message comes first and may hold anything.
    const m = /^\s+at .*?([\w-]+\.(?:js|tsx?))(?:\?[^:]*)?:(\d+):(\d+)\)?\s*$/.exec(line)
    if (m) frames.push(`${m[1]}:${m[2]}:${m[3]}`)
    if (frames.length === 8) break
  }
  return frames
}

const errorName = (e: unknown): string => (e instanceof Error ? e.constructor.name || 'Error' : typeof e)

/** Logs uncaught errors and unhandled rejections, at most `max` per page: an error in a loop says nothing new. */
export function logPageErrors(target: Pick<Window, 'addEventListener'>, log: (e: LogEvents['pageError']) => void, max = 50): void {
  let count = 0
  const add = (kind: 'error' | 'rejection', e: unknown): void => {
    if (count++ < max) log({ kind, name: errorName(e), frames: stackFrames((e as Error | undefined)?.stack) })
  }
  target.addEventListener('error', (e) => {
    // Not an error: the browser's note that a ResizeObserver runs again in the next frame.
    if (!e.error && /^ResizeObserver loop/.test(e.message)) return
    add('error', e.error)
  })
  target.addEventListener('unhandledrejection', (e) => add('rejection', e.reason))
}

/** Follows the agent's events and logs each turn when it ends: how long it took and its size. */
export function turnLog(log: (e: LogEvents['agentTurn']) => void, now: () => number = Date.now): (e: AgentEvent) => void {
  let start: number | null = null
  let usage = { input: 0, output: 0 }
  return (e) => {
    if (e.t === 'done' && e.usage) usage = { input: e.usage.input, output: e.usage.output }
    if (e.t !== 'state') return
    if (e.state === 'thinking' || e.state === 'tool') {
      if (start === null) {
        start = now()
        usage = { input: 0, output: 0 }
      }
    } else if (start !== null) {
      log({ ms: Math.round(now() - start), steps: e.step, ...usage, ok: e.state === 'idle' })
      start = null
    }
  }
}
