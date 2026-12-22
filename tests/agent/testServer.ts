// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Test helper: a local HTTP server standing in for a model API.

import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface MockRequest {
  method: string
  path: string
  headers: IncomingHttpHeaders
  // oxlint-disable-next-line no-explicit-any
  body: any
}

export interface Mock {
  url: string
  requests: MockRequest[]
  close(): Promise<void>
}

export type MockHandler = (req: MockRequest, res: ServerResponse, raw: IncomingMessage) => void | Promise<void>

export async function startMock(handler: MockHandler): Promise<Mock> {
  const requests: MockRequest[] = []
  const server = createServer((raw, res) => {
    let text = ''
    raw.setEncoding('utf8')
    raw.on('data', (c: string) => (text += c))
    raw.on('end', () => {
      let body: unknown = text
      try {
        body = text ? JSON.parse(text) : undefined
      } catch {
        // keep the text
      }
      const req: MockRequest = { method: raw.method ?? '', path: raw.url ?? '', headers: raw.headers, body }
      requests.push(req)
      void Promise.resolve(handler(req, res, raw)).catch((e: Error) => {
        res.statusCode = 500
        res.end(e.message)
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** Writes `data: <json>` events and ends the response (OpenAI style when done is given). */
export function sendSse(res: ServerResponse, events: (unknown | { event: string; data: unknown })[], done = true): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const e of events) {
    if (typeof e === 'object' && e !== null && 'event' in e && 'data' in e) {
      res.write(`event: ${(e as { event: string }).event}\ndata: ${JSON.stringify((e as { data: unknown }).data)}\n\n`)
    } else res.write(`data: ${JSON.stringify(e)}\n\n`)
  }
  if (done) res.write('data: [DONE]\n\n')
  res.end()
}
