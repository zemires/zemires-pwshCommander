// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentProvider, StreamPart } from '../../../src/shared/agent'
import { ollamaProvider } from '../../../src/renderer/src/agent/providers/ollama'
import type { ChatRequest } from '../../../src/renderer/src/agent/providers/types'
import { startMock, type Mock } from '../testServer'

let mock: Mock | undefined
afterEach(async () => {
  await mock?.close()
  mock = undefined
})

const signal = new AbortController().signal
const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'm1', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], temperature: null, ...over })
const prov = (over: Partial<AgentProvider> = {}): AgentProvider => ({ id: 'o', kind: 'ollama', name: 'O', baseUrl: mock!.url + '/v1', ...over })

async function parts(it: AsyncIterable<StreamPart>): Promise<StreamPart[]> {
  const out: StreamPart[] = []
  for await (const p of it) out.push(p)
  return out
}

const said = (content: string): object => ({ message: { role: 'assistant', content }, done: false })
const end = { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 7, eval_count: 2 }

function send(res: ServerResponse, lines: object[]): void {
  res.writeHead(200, { 'content-type': 'application/x-ndjson' })
  res.end(lines.map((l) => JSON.stringify(l) + '\n').join(''))
}

describe('ollamaProvider', () => {
  it('streams text from /api/chat with the context length', async () => {
    mock = await startMock((_r, res) => send(res, [{ message: { role: 'assistant', content: '', thinking: 'hm' }, done: false }, said('Hel'), said('lo'), end]))
    const out = await parts(ollamaProvider(prov(), undefined).stream(req(), signal))
    expect(out).toEqual([{ t: 'text', text: 'Hel' }, { t: 'text', text: 'lo' }, { t: 'done', usage: { input: 7, output: 2 } }])
    expect(mock.requests[0].path).toBe('/api/chat')
    expect(mock.requests[0].body).toEqual({
      model: 'm1',
      stream: true,
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
      options: { num_ctx: 32_768 },
      truncate: false,
      shift: false,
    })
  })

  it('takes the configured context length and temperature, a base URL without /v1 and a key', async () => {
    mock = await startMock((_r, res) => send(res, [end]))
    await parts(ollamaProvider(prov({ baseUrl: mock.url + '/', contextLength: 8192 }), 'k').stream(req({ temperature: 0.3 }), signal))
    expect(mock.requests[0].path).toBe('/api/chat')
    expect(mock.requests[0].body.options).toEqual({ num_ctx: 8192, temperature: 0.3 })
    expect(mock.requests[0].headers.authorization).toBe('Bearer k')
  })

  it('reads lines split anywhere, also inside a character', async () => {
    mock = await startMock(async (_r, res) => {
      res.writeHead(200)
      const bytes = Buffer.from([said('Zürich → ok'), end].map((l) => JSON.stringify(l)).join('\n'))
      for (let i = 0; i < bytes.length; i += 7) {
        res.write(bytes.subarray(i, i + 7))
        await new Promise((r) => setImmediate(r))
      }
      res.end()
    })
    const out = await parts(ollamaProvider(prov(), undefined).stream(req(), signal))
    expect(out[0]).toEqual({ t: 'text', text: 'Zürich → ok' })
    expect(out[1].t).toBe('done')
  })

  it('gives tool calls with their arguments as JSON text', async () => {
    const calls = (tool_calls: object[]): object => ({ message: { role: 'assistant', content: '', tool_calls }, done: false })
    mock = await startMock((_r, res) =>
      send(res, [calls([{ id: 'call_x', function: { index: 0, name: 'list_dir', arguments: { path: 'C:\\' } } }]), calls([{ function: { name: 'get_context' } }]), end]),
    )
    const out = await parts(ollamaProvider(prov(), undefined).stream(req(), signal))
    expect(out.filter((p) => p.t === 'toolCall')).toEqual([
      { t: 'toolCall', call: { id: 'call_x', name: 'list_dir', args: '{"path":"C:\\\\"}' } },
      { t: 'toolCall', call: { id: 'call_1', name: 'get_context', args: '{}' } },
    ])
  })

  it('sends history, tools and images', async () => {
    mock = await startMock((_r, res) => send(res, [end]))
    await parts(
      ollamaProvider(prov(), undefined).stream(
        req({
          messages: [
            { role: 'user', content: 'look', images: [{ mime: 'image/png', data: 'QUJD' }] },
            { role: 'assistant', content: '', toolCalls: [{ id: 'c0', name: 'list_dir', args: '{"path":"x"}' }, { id: 'c1', name: 'list_dir', args: 'not json' }] },
            { role: 'tool', callId: 'c0', name: 'list_dir', content: 'a.txt' },
          ],
          tools: [{ name: 'list_dir', description: 'List', parameters: { type: 'object', properties: {} }, changes: false }],
        }),
        signal,
      ),
    )
    const { body } = mock.requests[0]
    expect(body.messages.slice(1)).toEqual([
      { role: 'user', content: 'look', images: ['QUJD'] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c0', function: { name: 'list_dir', arguments: { path: 'x' } } }, { id: 'c1', function: { name: 'list_dir', arguments: {} } }] },
      { role: 'tool', tool_call_id: 'c0', tool_name: 'list_dir', content: 'a.txt' },
    ])
    expect(body.tools).toEqual([{ type: 'function', function: { name: 'list_dir', description: 'List', parameters: { type: 'object', properties: {} } } }])
  })

  // Both wordings of Ollama 0.40: with and without truncate:false.
  it.each([
    'request (6010 tokens) exceeds the available context size (4096 tokens), try increasing it',
    'the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length',
  ])('says where to raise the context: %s', async (error) => {
    mock = await startMock((_r, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error }))
    })
    await expect(parts(ollamaProvider(prov(), undefined).stream(req(), signal))).rejects.toThrow(
      /^The conversation does not fit the context of 32,768 tokens\. Raise "Context length" in Settings → Agent/,
    )
  })

  it('says so when the context runs full during the answer, and passes other errors on', async () => {
    mock = await startMock((r, res) => send(res, r.body.model === 'm1' ? [said('a'), { ...end, done_reason: 'length' }] : [{ error: 'model runner stopped' }]))
    const p = ollamaProvider(prov(), undefined)
    await expect(parts(p.stream(req(), signal))).rejects.toThrow(/does not fit the context/)
    await expect(parts(p.stream(req({ model: 'm2' }), signal))).rejects.toThrow('model runner stopped')
  })

  it('stops when aborted mid-stream', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(200)
      res.write(JSON.stringify(said('a')) + '\n')
      // never ends
    })
    const ac = new AbortController()
    const run = async (): Promise<void> => {
      for await (const _ of ollamaProvider(prov(), undefined).stream(req(), ac.signal)) ac.abort()
    }
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('lists the models, and refuses http to another computer', async () => {
    mock = await startMock((_r, res) => void res.end(JSON.stringify({ models: [{ name: 'qwen3' }, { name: 'llama3' }] })))
    expect(await ollamaProvider(prov(), undefined).models(signal)).toEqual(['llama3', 'qwen3'])
    expect(mock.requests[0].path).toBe('/api/tags')
    await expect(ollamaProvider(prov({ baseUrl: 'http://example.com/v1' }), undefined).models(signal)).rejects.toThrow(/https/)
  })
})
