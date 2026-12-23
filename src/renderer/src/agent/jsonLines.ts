// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// JSON lines (the streaming format of Ollama's API), parsed from a fetch body.

/** Yields each line's value; empty lines and lines that are not JSON are skipped. */
export async function* jsonLines(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let buf = ''
  let done = false
  try {
    while (!done) {
      const r = await reader.read()
      buf += r.value ? decoder.decode(r.value, { stream: true }) : decoder.decode()
      if (r.done) {
        done = true
        buf += '\n'
      }
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let v: unknown
        try {
          v = JSON.parse(line)
        } catch {
          continue
        }
        if (typeof v === 'object' && v !== null) yield v
      }
    }
  } finally {
    reader.releaseLock()
    if (!done) await body.cancel().catch(() => undefined)
  }
}
