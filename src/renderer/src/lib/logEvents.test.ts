// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { LogEvents } from '@shared/ipc'
import { logPageErrors, stackFrames, turnLog } from './logEvents'

const SECRET = 'C:\\Users\\jane\\pay.js:1:2'

describe('stackFrames', () => {
  it('keeps the script and the position only', () => {
    const stack = [
      `TypeError: cannot read '${SECRET}'`,
      SECRET,
      '    at load (http://tauri.localhost/assets/index-Bx3_a.js:12:345)',
      '    at http://localhost:5174/src/store/panels.ts?t=17000:40:7',
      '    at async Promise.all (index 0)',
      '    at <anonymous>',
    ].join('\n')
    expect(stackFrames(stack)).toEqual(['index-Bx3_a.js:12:345', 'panels.ts:40:7'])
    expect(stackFrames(undefined)).toEqual([])
  })
})

describe('logPageErrors', () => {
  function setup(max?: number) {
    const handlers: Record<string, (e: unknown) => void> = {}
    const logged: LogEvents['pageError'][] = []
    logPageErrors({ addEventListener: (n: string, h: unknown) => void (handlers[n] = h as (e: unknown) => void) } as never, (e) => logged.push(e), max)
    return { handlers, logged }
  }

  it('logs the type, never the message or a thrown value', () => {
    const { handlers, logged } = setup()
    handlers.error({ error: new RangeError(SECRET), message: SECRET })
    handlers.unhandledrejection({ reason: SECRET })
    handlers.error({ error: undefined, message: 'ResizeObserver loop completed with undelivered notifications.' })
    expect(logged.map((e) => [e.kind, e.name])).toEqual([
      ['error', 'RangeError'],
      ['rejection', 'string'],
    ])
    expect(JSON.stringify(logged)).not.toContain('jane')
  })

  it('stops after the limit', () => {
    const { handlers, logged } = setup(2)
    for (let i = 0; i < 5; i++) handlers.unhandledrejection({ reason: new Error('x') })
    expect(logged).toHaveLength(2)
  })
})

describe('turnLog', () => {
  it('logs a turn once, with its time and usage', () => {
    const logged: LogEvents['agentTurn'][] = []
    let t = 1000
    const on = turnLog((e) => logged.push(e), () => t)
    on({ t: 'state', state: 'idle', step: 0 })
    on({ t: 'state', state: 'thinking', step: 1 })
    on({ t: 'text', delta: SECRET })
    on({ t: 'state', state: 'tool', step: 1, detail: SECRET })
    t = 1500
    on({ t: 'state', state: 'thinking', step: 2 })
    on({ t: 'done', usage: { input: 10, output: 20 } })
    t = 1750
    on({ t: 'state', state: 'idle', step: 2 })
    on({ t: 'state', state: 'thinking', step: 1 })
    on({ t: 'state', state: 'error', step: 1, detail: SECRET })
    expect(logged).toEqual([
      { ms: 750, steps: 2, input: 10, output: 20, ok: true },
      { ms: 0, steps: 1, input: 0, output: 0, ok: false },
    ])
  })
})
