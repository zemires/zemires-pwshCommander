// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentProvider, StreamPart } from '../../../src/shared/agent'
import { sendSse, startMock, type Mock } from '../testServer'
import { anthropicProvider } from '../../../src/renderer/src/agent/providers/anthropic'
import type { ChatRequest } from '../../../src/renderer/src/agent/providers/types'

let mock: Mock | undefined
afterEach(async () => {
  await mock?.close()
  mock = undefined
})

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'claude-x',
  system: 'sys',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  temperature: null,
  ...over,
})

const prov = (): AgentProvider => ({ id: 'c', kind: 'anthropic', name: 'Claude', baseUrl: mock!.url })

async function parts(it: AsyncIterable<StreamPart>): Promise<StreamPart[]> {
  const out: StreamPart[] = []
  for await (const p of it) out.push(p)
  return out
}

const ev = (event: string, data: object): { event: string; data: object } => ({ event, data: { type: event, ...data } })

describe('anthropicProvider', () => {
  it('streams text and usage', async () => {
    mock = await startMock((_r, res) =>
      sendSse(
        res,
        [
          ev('message_start', { message: { usage: { input_tokens: 11, output_tokens: 1 } } }),
          ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
          ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hi ' } }),
          ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'there' } }),
          ev('content_block_stop', { index: 0 }),
          ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }),
          ev('message_stop', {}),
        ],
        false,
      ),
    )
    const out = await parts(anthropicProvider(prov(), 'ak').stream(req(), new AbortController().signal))
    expect(out).toEqual([{ t: 'text', text: 'Hi ' }, { t: 'text', text: 'there' }, { t: 'done', usage: { input: 11, output: 5 } }])
    const r = mock.requests[0]
    expect(r.path).toBe('/v1/messages')
    expect(r.headers['x-api-key']).toBe('ak')
    expect(r.headers['anthropic-version']).toBe('2023-06-01')
    expect(r.body).toMatchObject({ model: 'claude-x', max_tokens: 8192, system: 'sys', stream: true })
  })

  it('sends images of a user message as base64 image blocks before its text (explain vision, #174)', async () => {
    mock = await startMock((_r, res) => sendSse(res, [ev('message_stop', {})]))
    const messages = [{ role: 'user' as const, content: 'look', images: [{ mime: 'image/png' as const, data: 'QUJD' }] }]
    await parts(anthropicProvider(prov(), 'k').stream(req({ messages }), new AbortController().signal))
    expect(mock.requests[0].body.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        { type: 'text', text: 'look' },
      ],
    })
  })

  it('assembles a tool_use with split input_json', async () => {
    mock = await startMock((_r, res) =>
      sendSse(
        res,
        [
          ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'list_dir', input: {} } }),
          ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } }),
          ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '"C:\\\\"}' } }),
          ev('content_block_stop', { index: 0 }),
          ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'tu2', name: 'get_context', input: {} } }),
          ev('content_block_stop', { index: 1 }),
          ev('message_stop', {}),
        ],
        false,
      ),
    )
    const out = await parts(anthropicProvider(prov(), 'ak').stream(req(), new AbortController().signal))
    expect(out.filter((p) => p.t === 'toolCall')).toEqual([
      { t: 'toolCall', call: { id: 'tu1', name: 'list_dir', args: '{"path":"C:\\\\"}' } },
      { t: 'toolCall', call: { id: 'tu2', name: 'get_context', args: '{}' } },
    ])
  })

  it('maps history: tool results merge into one user message', async () => {
    mock = await startMock((_r, res) => sendSse(res, [ev('message_stop', {})], false))
    await parts(
      anthropicProvider(prov(), 'ak').stream(
        req({
          messages: [
            { role: 'user', content: 'go' },
            {
              role: 'assistant',
              content: 'Looking.',
              toolCalls: [
                { id: 'a', name: 'list_dir', args: '{"path":"C:\\\\"}' },
                { id: 'b', name: 'get_context', args: '' },
              ],
            },
            { role: 'tool', callId: 'a', name: 'list_dir', content: 'x' },
            { role: 'tool', callId: 'b', name: 'get_context', content: 'y' },
          ],
          tools: [{ name: 'list_dir', description: 'List', parameters: { type: 'object' }, changes: false }],
          temperature: 0.5,
        }),
        new AbortController().signal,
      ),
    )
    const body = mock.requests[0].body
    expect(body.messages).toEqual([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Looking.' },
          { type: 'tool_use', id: 'a', name: 'list_dir', input: { path: 'C:\\' } },
          { type: 'tool_use', id: 'b', name: 'get_context', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'x' },
          { type: 'tool_result', tool_use_id: 'b', content: 'y' },
        ],
      },
    ])
    expect(body.tools).toEqual([{ name: 'list_dir', description: 'List', input_schema: { type: 'object' } }])
    expect(body.temperature).toBe(0.5)
  })

  it('gives a tool_use without an id one, so it can be answered', async () => {
    mock = await startMock((_r, res) =>
      sendSse(res, [ev('content_block_start', { index: 3, content_block: { type: 'tool_use', name: 'get_context' } }), ev('content_block_stop', { index: 3 })], false),
    )
    const out = await parts(anthropicProvider(prov(), 'ak').stream(req(), new AbortController().signal))
    expect(out[0]).toEqual({ t: 'toolCall', call: { id: 'call_3', name: 'get_context', args: '{}' } })
  })

  it('does not follow redirects (the key would go along)', async () => {
    mock = await startMock((r, res) => {
      if (r.path.startsWith('/v1/')) {
        res.writeHead(302, { location: `${mock!.url}/elsewhere` })
        res.end()
      } else sendSse(res, [], false)
    })
    await expect(parts(anthropicProvider(prov(), 'ak').stream(req(), new AbortController().signal))).rejects.toThrow()
    await expect(anthropicProvider(prov(), 'ak').models(new AbortController().signal)).rejects.toThrow()
    expect(mock.requests.map((r) => r.path)).not.toContain('/elsewhere')
  })

  it('throws on an error event', async () => {
    mock = await startMock((_r, res) => sendSse(res, [ev('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })], false))
    await expect(parts(anthropicProvider(prov(), 'ak').stream(req(), new AbortController().signal))).rejects.toThrow('Overloaded')
  })

  it('hides the key in an HTTP error', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(401)
      res.end('{"error":{"message":"invalid x-api-key ak-secret"}}')
    })
    const err = await parts(anthropicProvider(prov(), 'ak-secret').stream(req(), new AbortController().signal)).catch((e: Error) => e)
    expect((err as Error).message).toContain('401')
    expect((err as Error).message).not.toContain('ak-secret')
  })

  it('lists models', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'claude-b' }, { id: 'claude-a' }] }))
    })
    expect(await anthropicProvider(prov(), 'ak').models(new AbortController().signal)).toEqual(['claude-a', 'claude-b'])
    // The API pages by 20 by default: ask for all at once.
    expect(mock.requests[0].path).toBe('/v1/models?limit=1000')
  })
})
