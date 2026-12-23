// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentProvider, StreamPart } from '../../../src/shared/agent'
import { sendSse, startMock, type Mock } from '../testServer'
import { openAiProvider } from '../../../src/renderer/src/agent/providers/openai'
import type { ChatRequest } from '../../../src/renderer/src/agent/providers/types'

let mock: Mock | undefined
afterEach(async () => {
  await mock?.close()
  mock = undefined
})

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'm1',
  system: 'sys',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  temperature: null,
  ...over,
})

const prov = (over: Partial<AgentProvider> = {}): AgentProvider => ({ id: 'p', kind: 'openai', name: 'P', baseUrl: mock!.url + '/v1', ...over })

async function parts(it: AsyncIterable<StreamPart>): Promise<StreamPart[]> {
  const out: StreamPart[] = []
  for await (const p of it) out.push(p)
  return out
}

const delta = (d: object): object => ({ choices: [{ index: 0, delta: d }] })

describe('openAiProvider', () => {
  it('streams text', async () => {
    mock = await startMock((_r, res) =>
      sendSse(res, [delta({ content: 'Hel' }), delta({ content: 'lo' }), { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }]),
    )
    const out = await parts(openAiProvider(prov(), 'k').stream(req(), new AbortController().signal))
    expect(out).toEqual([{ t: 'text', text: 'Hel' }, { t: 'text', text: 'lo' }, { t: 'done', usage: { input: 7, output: 2 } }])
    expect(mock.requests[0].path).toBe('/v1/chat/completions')
    expect(mock.requests[0].headers.authorization).toBe('Bearer k')
    expect(mock.requests[0].body).toMatchObject({ model: 'm1', stream: true, stream_options: { include_usage: true } })
  })

  it('sends images of a user message as data URLs after its text (explain vision, #174)', async () => {
    mock = await startMock((_r, res) => sendSse(res, [delta({ content: 'ok' })]))
    const messages = [{ role: 'user' as const, content: 'look', images: [{ mime: 'image/jpeg' as const, data: 'QUJD' }] }]
    await parts(openAiProvider(prov(), 'k').stream(req({ messages }), new AbortController().signal))
    expect(mock.requests[0].body.messages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
      ],
    })
  })

  it('assembles parallel tool calls', async () => {
    mock = await startMock((_r, res) =>
      sendSse(res, [
        delta({ tool_calls: [{ index: 0, id: 'c0', type: 'function', function: { name: 'list_dir', arguments: '{"pa' } }] }),
        delta({ tool_calls: [{ index: 1, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path"' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"C:\\\\' } }] }),
        delta({ tool_calls: [{ index: 1, function: { arguments: ':"a.txt"}' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] }),
      ]),
    )
    const out = await parts(openAiProvider(prov(), 'k').stream(req(), new AbortController().signal))
    expect(out.filter((p) => p.t === 'toolCall')).toEqual([
      { t: 'toolCall', call: { id: 'c0', name: 'list_dir', args: '{"path":"C:\\\\"}' } },
      { t: 'toolCall', call: { id: 'c1', name: 'read_file', args: '{"path":"a.txt"}' } },
    ])
    expect(out.at(-1)?.t).toBe('done')
  })

  it('sends history and tools', async () => {
    mock = await startMock((_r, res) => sendSse(res, [delta({ content: 'ok' })]))
    const p = openAiProvider(prov(), 'k')
    await parts(
      p.stream(
        req({
          messages: [
            { role: 'user', content: 'list' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'c0', name: 'list_dir', args: '{}' }] },
            { role: 'tool', callId: 'c0', name: 'list_dir', content: 'a.txt' },
          ],
          tools: [{ name: 'list_dir', description: 'List', parameters: { type: 'object', properties: {} }, changes: false }],
          temperature: 0.3,
        }),
        new AbortController().signal,
      ),
    )
    const body = mock.requests[0].body
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'list' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c0', content: 'a.txt' },
    ])
    expect(body.tools).toEqual([{ type: 'function', function: { name: 'list_dir', description: 'List', parameters: { type: 'object', properties: {} } } }])
    expect(body.temperature).toBe(0.3)

    await parts(p.stream(req(), new AbortController().signal))
    expect(mock.requests[1].body.tools).toBeUndefined()
    expect(mock.requests[1].body.temperature).toBeUndefined()
  })

  it('uses the azure deployment URL and api-key header', async () => {
    mock = await startMock((_r, res) => sendSse(res, [delta({ content: 'x' })]))
    const p = openAiProvider({ id: 'az', kind: 'azure', name: 'Az', baseUrl: mock.url, deployment: 'gpt4o' }, 'azkey')
    await parts(p.stream(req(), new AbortController().signal))
    expect(mock.requests[0].path).toBe('/openai/deployments/gpt4o/chat/completions?api-version=2024-10-21')
    expect(mock.requests[0].headers['api-key']).toBe('azkey')
    expect(mock.requests[0].headers.authorization).toBeUndefined()
  })

  it('error carries status, never the key', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(401, 'Unauthorized')
      res.end('bad key sk-123')
    })
    const err = await parts(openAiProvider(prov(), 'sk-123').stream(req(), new AbortController().signal)).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('401')
    expect((err as Error).message).toContain('***')
    expect((err as Error).message).not.toContain('sk-123')
  })

  it('says what to do when the conversation is longer than the context', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens.", code: 'context_length_exceeded' } }))
    })
    await expect(parts(openAiProvider(prov(), 'k').stream(req(), new AbortController().signal))).rejects.toThrow(/^The conversation is longer than the model's context\. Start a new chat/)
  })

  it('does not follow redirects (the key would go along)', async () => {
    mock = await startMock((r, res) => {
      if (r.path.startsWith('/v1/') || r.path.startsWith('/openai/')) {
        res.writeHead(302, { location: `${mock!.url}/elsewhere` })
        res.end()
      } else sendSse(res, [])
    })
    const s = new AbortController().signal
    await expect(parts(openAiProvider(prov(), 'k').stream(req(), s))).rejects.toThrow()
    await expect(parts(openAiProvider(prov({ kind: 'azure', baseUrl: mock.url, deployment: 'd' }), 'k').stream(req(), s))).rejects.toThrow()
    await expect(openAiProvider(prov(), 'k').models(s)).rejects.toThrow()
    expect(mock.requests.map((r) => r.path)).not.toContain('/elsewhere')
  })

  it('stops when aborted mid-stream', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify(delta({ content: 'a' }))}\n\n`)
      // never ends
    })
    const ac = new AbortController()
    const got: StreamPart[] = []
    const err = await (async () => {
      for await (const p of openAiProvider(prov(), 'k').stream(req(), ac.signal)) {
        got.push(p)
        ac.abort()
      }
    })().catch((e: Error) => e)
    expect(got).toEqual([{ t: 'text', text: 'a' }])
    expect((err as Error).name).toBe('AbortError')
  })

  it('lists models of openai and an azure deployment', async () => {
    mock = await startMock((r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (r.path === '/v1/models') res.end(JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] }))
      else res.end('{}')
    })
    const s = new AbortController().signal
    expect(await openAiProvider(prov(), 'k').models(s)).toEqual(['a', 'b'])
    expect(await openAiProvider(prov({ kind: 'azure', deployment: 'dep' }), 'k').models(s)).toEqual(['dep'])
  })

  it('says what came instead of JSON', async () => {
    // What the retired GitHub Models catalog answers (models.github.ai/catalog/models).
    mock = await startMock((_r, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('OK\n')
    })
    const s = new AbortController().signal
    await expect(openAiProvider(prov(), 'k').models(s)).rejects.toThrow(/\/v1\/models did not answer with JSON: "OK"$/)
  })

  it('rejects an http base that is not on this computer', async () => {
    const p = openAiProvider({ id: 'x', kind: 'openaiCompatible', name: 'X', baseUrl: 'http://example.com/v1' }, undefined)
    await expect(parts(p.stream(req(), new AbortController().signal))).rejects.toThrow(/https/)
    await expect(p.models(new AbortController().signal)).rejects.toThrow(/https/)
  })
})
