// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Server-sent events (the streaming format of the chat APIs), parsed from a fetch body.

export interface SseEvent {
  event?: string
  data: string
}

/** Yields each event of the stream; stops at `data: [DONE]` (OpenAI's end marker). */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let buf = ''
  let event: string | undefined
  let data: string[] = []
  let done = false

  // One line of the stream; returns an event when the line ends one.
  const line = (l: string): SseEvent | undefined => {
    if (l === '') {
      if (data.length === 0 && event === undefined) return undefined
      const e: SseEvent = { data: data.join('\n') }
      if (event !== undefined) e.event = event
      event = undefined
      data = []
      return e
    }
    if (l.startsWith(':')) return undefined
    const i = l.indexOf(':')
    const field = i < 0 ? l : l.slice(0, i)
    let value = i < 0 ? '' : l.slice(i + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') data.push(value)
    else if (field === 'event') event = value
    return undefined
  }

  try {
    while (!done) {
      const r = await reader.read()
      buf += r.value ? decoder.decode(r.value, { stream: true }) : decoder.decode()
      if (r.done) {
        done = true
        buf += '\n\n'
      }
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        const e = line(l)
        if (!e) continue
        if (e.data === '[DONE]') return
        yield e
      }
    }
  } finally {
    reader.releaseLock()
    if (!done) await body.cancel().catch(() => undefined)
  }
}
