// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { sseEvents } from '../../src/renderer/src/agent/sse'

function stream(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(typeof x === 'string' ? enc.encode(x) : x)
      c.close()
    },
  })
}

async function collect(chunks: (string | Uint8Array)[]): Promise<{ event?: string; data: string }[]> {
  const out: { event?: string; data: string }[] = []
  for await (const e of sseEvents(stream(chunks))) out.push(e)
  return out
}

describe('sseEvents', () => {
  it('parses events', async () => {
    expect(await collect(['event: a\ndata: 1\n\ndata: 2\n\n'])).toEqual([{ event: 'a', data: '1' }, { data: '2' }])
  })

  it('joins multi-line data and skips comments', async () => {
    expect(await collect([': ping\n\ndata: x\ndata: y\n\n'])).toEqual([{ data: 'x\ny' }])
  })

  it('splits anywhere', async () => {
    const text = 'event: m\ndata: {"t":"€uro"}\n\ndata: second\n\n'
    const bytes = new TextEncoder().encode(text)
    const whole = await collect([bytes])
    expect(whole).toEqual([{ event: 'm', data: '{"t":"€uro"}' }, { data: 'second' }])
    for (let i = 1; i < bytes.length; i++) {
      expect(await collect([bytes.slice(0, i), bytes.slice(i)])).toEqual(whole)
    }
  })

  it('stops at [DONE]', async () => {
    expect(await collect(['data: 1\n\ndata: [DONE]\n\ndata: 2\n\n'])).toEqual([{ data: '1' }])
  })

  it('handles CRLF line endings', async () => {
    expect(await collect(['event: a\r\ndata: 1\r\n\r\n'])).toEqual([{ event: 'a', data: '1' }])
  })

  it('yields a last event without a trailing blank line', async () => {
    expect(await collect(['data: tail'])).toEqual([{ data: 'tail' }])
  })
})
