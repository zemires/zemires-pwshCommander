// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent, ChatMessage, StreamPart, ToolCall } from '../../src/shared/agent'
import { AgentChat, estimateTokens, fitHistory, historyTokens, type ToolRunner } from '../../src/renderer/src/agent/loop'
import { createProvider } from '../../src/renderer/src/agent/providers'
import type { ChatProvider, ChatRequest } from '../../src/renderer/src/agent/providers/types'
import { sendSse, startMock, type Mock } from './testServer'

/** A provider that answers each call with the next scripted reply (or throws it). */
function scripted(replies: (StreamPart[] | Error)[]): ChatProvider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = []
  return {
    requests,
    async *stream(req) {
      requests.push(structuredClone(req))
      const r = replies[Math.min(requests.length - 1, replies.length - 1)]
      if (r instanceof Error) throw r
      for (const p of r) yield p
    },
    models: async () => [],
  }
}

const text = (t: string): StreamPart[] => [{ t: 'text', text: t }, { t: 'done' }]
const call = (c: Partial<ToolCall> = {}): StreamPart[] => [{ t: 'toolCall', call: { id: 'c1', name: 'list_dir', args: '{}', ...c } }, { t: 'done' }]

function setup(o: { maxContextChars?: number; maxToolResultChars?: number } = {}): { chat: AgentChat; events: AgentEvent[] } {
  const events: AgentEvent[] = []
  return { chat: new AgentChat({ emit: (e) => events.push(e), ...o }), events }
}

const opts = (provider: ChatProvider, runTool: ToolRunner = async () => 'ok', maxSteps = 20) => ({
  provider,
  model: 'm',
  system: 'sys',
  tools: [],
  temperature: null,
  maxSteps,
  runTool,
})

const states = (events: AgentEvent[]): string[] => events.filter((e) => e.t === 'state').map((e) => (e as { state: string }).state)

describe('AgentChat', () => {
  it('answers plainly', async () => {
    const { chat, events } = setup()
    await chat.send('hi', opts(scripted([text('hello')])))
    expect(events).toEqual([
      { t: 'state', state: 'thinking', step: 1 },
      { t: 'text', delta: 'hello' },
      { t: 'done' },
      { t: 'state', state: 'idle', step: 1 },
    ])
    expect(chat.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ])
    expect(chat.running).toBe(false)
  })

  it('runs a tool and sends its result back', async () => {
    const { chat, events } = setup()
    const p = scripted([call({ id: 'x1' }), text('done')])
    const seen: ToolCall[] = []
    await chat.send('list', opts(p, async (c) => (seen.push(c), 'a.txt')))
    expect(seen.map((c) => c.id)).toEqual(['x1'])
    expect(p.requests).toHaveLength(2)
    expect(p.requests[1].messages.at(-1)).toEqual({ role: 'tool', callId: 'x1', name: 'list_dir', content: 'a.txt' })
    expect(events).toContainEqual({ t: 'tool', call: { id: 'x1', name: 'list_dir', args: '{}' } })
    expect(states(events)).toEqual(['thinking', 'tool', 'thinking', 'idle'])
  })

  it('stops after maxSteps', async () => {
    const { chat } = setup()
    const p = scripted([call()])
    await chat.send('loop', opts(p, async () => 'ok', 2))
    expect(p.requests).toHaveLength(2)
  })

  it('cancels while waiting for a tool', async () => {
    const { chat, events } = setup()
    const runTool: ToolRunner = (_c, signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    const done = chat.send('x', opts(scripted([call({ id: 'w' })]), runTool))
    await new Promise((r) => setTimeout(r, 10))
    chat.cancel()
    await done
    expect(states(events).at(-1)).toBe('idle')
    expect(chat.messages.at(-1)).toEqual({ role: 'tool', callId: 'w', name: 'list_dir', content: 'cancelled by user' })
    expect(chat.running).toBe(false)
  })

  it('keeps partial text when cancelled mid-stream', async () => {
    const { chat } = setup()
    const p: ChatProvider = {
      async *stream(_req, signal) {
        yield { t: 'text', text: 'part' }
        await new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new DOMException('x', 'AbortError'))))
      },
      models: async () => [],
    }
    const done = chat.send('x', opts(p))
    await new Promise((r) => setTimeout(r, 10))
    chat.cancel()
    await done
    expect(chat.messages.at(-1)).toEqual({ role: 'assistant', content: 'part [cancelled]' })
  })

  it('reports a provider error and works again afterwards', async () => {
    const { chat, events } = setup()
    await chat.send('x', opts(scripted([new Error('401 Unauthorized')])))
    expect(events.at(-1)).toEqual({ t: 'state', state: 'error', step: 1, detail: '401 Unauthorized' })
    expect(chat.running).toBe(false)
    await chat.send('y', opts(scripted([text('ok')])))
    expect(chat.messages.at(-1)).toEqual({ role: 'assistant', content: 'ok' })
  })

  it('trims old turns but keeps the latest', async () => {
    // 'first question' (14) + reply (30) + 'second' (6) = 50 > 40
    const { chat } = setup({ maxContextChars: 40 })
    const p = scripted([text('a'.repeat(30))])
    await chat.send('first question', opts(p))
    await chat.send('second', opts(p))
    const sent: ChatMessage[] = p.requests[1].messages
    expect(sent[0]).toEqual({ role: 'user', content: 'second' })
    // a single turn over the budget is still sent
    const big = setup({ maxContextChars: 5 })
    const q = scripted([text('x')])
    await big.chat.send('a long question', opts(q))
    expect(q.requests[0].messages).toEqual([{ role: 'user', content: 'a long question' }])
  })

  it('truncates long tool results', async () => {
    const { chat } = setup({ maxToolResultChars: 10 })
    await chat.send('x', opts(scripted([call(), text('k')]), async () => '0123456789abcdef'))
    const tool = chat.messages.find((m) => m.role === 'tool')
    expect(tool).toMatchObject({ content: '0123456789… [truncated 6 chars]' })
  })

  it('refuses a second send while running', async () => {
    const { chat } = setup()
    const runTool: ToolRunner = (_c, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve('x')))
    const first = chat.send('a', opts(scripted([call()]), runTool))
    await expect(chat.send('b', opts(scripted([text('x')])))).rejects.toThrow('Agent is busy')
    chat.cancel()
    await first
  })

  it('reset during a stream leaves an empty conversation', async () => {
    const { chat } = setup()
    const p: ChatProvider = {
      async *stream(_req, signal) {
        yield { t: 'text', text: 'part' }
        await new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new DOMException('x', 'AbortError'))))
      },
      models: async () => [],
    }
    const done = chat.send('x', opts(p))
    await new Promise((r) => setTimeout(r, 10))
    chat.reset()
    await done
    expect(chat.messages).toEqual([])
  })

  it('reset while waiting for a tool leaves an empty conversation', async () => {
    const { chat } = setup()
    const runTool: ToolRunner = (_c, signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    const done = chat.send('x', opts(scripted([call()]), runTool))
    await new Promise((r) => setTimeout(r, 10))
    chat.reset()
    await done
    expect(chat.messages).toEqual([])
  })

  it('does not run tools on the last step and says why it stopped', async () => {
    const { chat, events } = setup()
    let ran = 0
    await chat.send('loop', opts(scripted([call()]), async () => (ran++, 'ok'), 2))
    expect(ran).toBe(1)
    const tools = chat.messages.filter((m) => m.role === 'tool')
    expect(tools.at(-1)).toMatchObject({ content: 'Not run: the step limit (2) was reached.' })
    expect(events).toContainEqual({ t: 'text', delta: '\n\nStopped after 2 steps.' })
    expect(chat.messages.at(-1)).toEqual({ role: 'assistant', content: 'Stopped after 2 steps.' })
  })

  it('reset empties the conversation', async () => {
    const { chat } = setup()
    await chat.send('a', opts(scripted([text('b')])))
    chat.reset()
    expect(chat.messages).toEqual([])
  })
})

describe('a context length set by the app (Ollama)', () => {
  const tokens = (ms: ChatMessage[]): number => ms.reduce((n, m) => n + estimateTokens(m.content), 0)
  const tool = (id: string, content: string): ChatMessage => ({ role: 'tool', callId: id, name: 'read_file', content })

  it('counts digits and punctuation as tokens, letters as a quarter', () => {
    expect(estimateTokens('list the files')).toBe(4)
    expect(estimateTokens('2026-12-01')).toBe(10)
    expect(estimateTokens('4f7a9c1e')).toBe(8)
  })

  it('leaves room for the answer, the system prompt and the tools', () => {
    expect(historyTokens(32_768, 13_000)).toBe(32_768 - 4096 - 13_000)
    expect(historyTokens(4096, 13_000)).toBe(0)
  })

  it('drops old turns, then the oldest tool results, and cuts the newest', () => {
    const turn: ChatMessage[] = [{ role: 'user', content: 'now' }, tool('a', 'A'.repeat(4000)), tool('b', 'B'.repeat(4000)), tool('c', '7'.repeat(1000))]
    const all: ChatMessage[] = [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'x'.repeat(2000) }, ...turn]
    expect(fitHistory(all, 10_000)).toEqual(all)

    const some = fitHistory(all, 2200)
    expect(some.map((m) => m.content[0])).toEqual(['n', '[', 'B', '7'])
    expect(tokens(some)).toBeLessThanOrEqual(2200)

    const tight = fitHistory(all, 600)
    expect(tight.map((m) => m.content[0])).toEqual(['n', '[', '[', '7'])
    expect(tight[3].content).toMatch(/^7{100,}\n\[Cut here to save context\.\]$/)
    expect(tokens(tight)).toBeLessThanOrEqual(600)
    // The conversation itself keeps everything.
    expect(turn[1].content).toHaveLength(4000)
  })

  it('keeps every request of a long turn within it', async () => {
    const { chat } = setup()
    const p = scripted([call(), call(), call(), call(), text('done')])
    await chat.send('read them', { ...opts(p, async () => '9'.repeat(15_000)), contextLength: 8192 })
    expect(p.requests).toHaveLength(5)
    for (const r of p.requests) expect(tokens(r.messages)).toBeLessThanOrEqual(historyTokens(8192, 0))
    expect(p.requests[4].messages.at(-1)?.content.startsWith('999')).toBe(true)
    expect(chat.messages.filter((m) => m.role === 'tool').every((m) => m.content.length === 15_000)).toBe(true)
  })
})

describe('createProvider', () => {
  let mock: Mock | undefined
  afterEach(async () => {
    await mock?.close()
    mock = undefined
  })

  it('picks the wire format by kind', async () => {
    mock = await startMock((_r, res) => sendSse(res, [], false))
    const s = new AbortController().signal
    const req: ChatRequest = { model: 'm', system: 's', messages: [{ role: 'user', content: 'x' }], tools: [], temperature: null }
    for await (const _ of createProvider({ id: 'a', kind: 'anthropic', name: 'A', baseUrl: mock.url }, 'k').stream(req, s)) void _
    for await (const _ of createProvider({ id: 'o', kind: 'ollama', name: 'O', baseUrl: mock.url + '/v1' }, undefined).stream(req, s)) void _
    expect(mock.requests.map((r) => r.path)).toEqual(['/v1/messages', '/api/chat'])
  })
})
