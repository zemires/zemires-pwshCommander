// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_AGENT, type AgentConfig, type ChatMessage, type ExplainEvent, type StreamPart } from '../../src/shared/agent'
import { AgentService } from '../../src/renderer/src/agent/service'
import { FALLBACK_EXPLAIN, explainSystemPrompt, runExplain } from '../../src/renderer/src/agent/explain'
import type { ChatProvider } from '../../src/renderer/src/agent/providers/types'
import { sendSse, startMock, type Mock } from './testServer'

let mock: Mock | undefined
afterEach(async () => {
  await mock?.close()
  mock = undefined
})

function setup(config: Partial<AgentConfig>, key?: string): AgentService {
  const keys = new Map<string, string>()
  if (key) keys.set('p', key)
  return new AgentService({
    secrets: { get: (id) => keys.get(id) },
    config: () => ({ ...DEFAULT_AGENT, ...config }),
    instructions: () => ({ instructions: 'CHAT', overlay: 'MINE', explain: 'EXPLAIN' }),
    emit: () => undefined,
  })
}

const provider = (over: object = {}): AgentConfig['providers'][number] => ({ id: 'p', kind: 'openaiCompatible', name: 'Local', baseUrl: mock!.url + '/v1', ...over })

/** A provider that yields the parts, waiting for `gate` before the last one. */
function fakeProvider(parts: StreamPart[], gate?: Promise<void>): ChatProvider {
  return {
    async *stream(_req, signal) {
      for (let i = 0; i < parts.length; i++) {
        if (gate && i === parts.length - 1) await gate
        if (signal.aborted) throw new DOMException('aborted', 'AbortError')
        yield parts[i]
      }
    },
    models: () => Promise.resolve([]),
  }
}

describe('explain run (#174)', () => {
  it('asks the provider in use once, with the explain prompt, the user’s instructions and no tools', async () => {
    mock = await startMock((_r, res) => sendSse(res, [{ choices: [{ delta: { content: '## What it is' } }] }, { choices: [{ delta: { content: '\nA note.' } }] }]))
    const service = setup({ providers: [provider()], provider: 'p', model: 'm', temperature: 0.2 }, 'k')
    const deltas: string[] = []
    const r = await service.explain({ prompt: 'Explain this file.', maxCalls: 8 }, (e) => e.t === 'text' && deltas.push(e.delta), new AbortController().signal)
    expect(r).toMatchObject({ text: '## What it is\nA note.', provider: 'Local', kind: 'openaiCompatible', model: 'm' })
    expect(deltas.join('')).toBe(r.text)
    const body = mock.requests[0].body
    expect(body.tools).toBeUndefined()
    expect(body.temperature).toBe(0.2)
    expect(body.messages[0]).toEqual({ role: 'system', content: 'EXPLAIN\n\n## User instructions\n\nMINE' })
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'Explain this file.' })
    expect(JSON.stringify(body)).not.toContain('CHAT')
  })

  it('sends the images with the final call only, after parts', async () => {
    const seen: ChatMessage[][] = []
    const p: ChatProvider = {
      async *stream(req) {
        seen.push(req.messages)
        yield { t: 'text', text: `answer ${seen.length}` }
      },
      models: () => Promise.resolve([]),
    }
    const images = [{ mime: 'image/jpeg' as const, data: 'AA==' }]
    const r = await runExplain(
      p,
      { model: 'm', system: 's', prompt: 'main', temperature: null, maxCalls: 8, images, parts: [{ title: 'a', prompt: 'part a' }], combine: (a) => `combine ${a.length}` },
      () => undefined,
      new AbortController().signal,
    )
    expect(r.text).toBe('answer 2')
    expect(seen[0]).toEqual([{ role: 'user', content: 'part a' }])
    expect(seen[1]).toEqual([{ role: 'user', content: 'combine 1', images }])
  })

  it('refuses without a provider, without a key, and for GitHub Copilot', async () => {
    const signal = new AbortController().signal
    await expect(setup({}).explain({ prompt: 'x', maxCalls: 8 }, () => undefined, signal)).rejects.toThrow('No agent provider')
    mock = await startMock((_r, res) => sendSse(res, []))
    await expect(setup({ providers: [provider({ kind: 'openai' })], provider: 'p', model: 'm' }).explain({ prompt: 'x', maxCalls: 8 }, () => undefined, signal)).rejects.toThrow('No API key stored for Local')
    await expect(setup({ providers: [provider({ kind: 'copilot', name: 'GitHub Copilot' })], provider: 'p', model: 'auto' }).explain({ prompt: 'x', maxCalls: 8 }, () => undefined, signal)).rejects.toThrow(
      'Explain does not work with GitHub Copilot yet',
    )
    expect(mock.requests).toHaveLength(0)
  })

  it('streams deltas and stops when aborted', async () => {
    const call = { model: 'm', system: 's', prompt: 'p', temperature: null, maxCalls: 8 }
    const done = await runExplain(fakeProvider([{ t: 'text', text: 'a' }, { t: 'text', text: 'b' }, { t: 'done', usage: { input: 3, output: 2 } }]), call, () => undefined, new AbortController().signal)
    expect(done).toEqual({ text: 'ab', usage: { input: 3, output: 2 } })
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const ctl = new AbortController()
    const seen: string[] = []
    const run = runExplain(fakeProvider([{ t: 'text', text: 'a' }, { t: 'text', text: 'b' }], gate), call, (e) => e.t === 'text' && seen.push(e.delta), ctl.signal)
    await new Promise((r) => setTimeout(r, 5))
    ctl.abort()
    open()
    await expect(run).rejects.toThrow('aborted')
    expect(seen).toEqual(['a'])
  })

  it('explains parts one by one, then combines their answers', async () => {
    const asked: { messages: ChatMessage[]; tools: number }[] = []
    let n = 0
    const provider: ChatProvider = {
      async *stream(req) {
        asked.push({ messages: req.messages, tools: req.tools.length })
        n++
        yield { t: 'text', text: n <= 2 ? `answer ${n}` : 'whole' }
        yield { t: 'done', usage: { input: 10, output: 1 } }
      },
      models: () => Promise.resolve([]),
    }
    const events: ExplainEvent[] = []
    const r = await runExplain(
      provider,
      {
        model: 'm',
        system: 's',
        prompt: 'main',
        temperature: null,
        maxCalls: 8,
        parts: [
          { title: 'Sheet1', prompt: 'p1' },
          { title: 'Sheet2', prompt: 'p2' },
        ],
        combine: (a) => `main + ${a.map((x) => `${x.title}=${x.text}`).join(', ')}`,
      },
      (e) => events.push(e),
      new AbortController().signal,
    )
    expect(asked.map((a) => a.messages[0].content)).toEqual(['p1', 'p2', 'main + Sheet1=answer 1, Sheet2=answer 2'])
    expect(r).toEqual({ text: 'whole', usage: { input: 30, output: 3 }, parts: [{ title: 'Sheet1', text: 'answer 1' }, { title: 'Sheet2', text: 'answer 2' }] })
    expect(events.filter((e) => e.t === 'step').map((e) => (e as { label: string }).label)).toEqual(['Part 1 of 2: Sheet1', 'Part 2 of 2: Sheet2', 'Combining the parts'])
    expect(events.filter((e) => e.t === 'text')).toEqual([{ t: 'text', delta: 'whole' }])
  })

  it('leaves parts beyond the call limit out and says so', async () => {
    const prompts: string[] = []
    const provider: ChatProvider = {
      async *stream(req) {
        prompts.push(String(req.messages[0].content))
        yield { t: 'text', text: 'x' }
      },
      models: () => Promise.resolve([]),
    }
    const parts = ['a', 'b', 'c', 'd'].map((t) => ({ title: t, prompt: t }))
    const r = await runExplain(provider, { model: 'm', system: 's', prompt: 'main', temperature: null, maxCalls: 3, parts, combine: (a) => a.map((x) => x.title).join('|') }, () => undefined, new AbortController().signal)
    expect(prompts).toEqual(['a', 'b', 'a|b|2 more parts'])
    expect(r.parts?.at(-1)?.text).toContain('limit of 3 calls')
  })

  it('runs read tools until the model answers; the last call allowed has no tools', async () => {
    const seen: { tools: number; messages: ChatMessage[] }[] = []
    const provider: ChatProvider = {
      async *stream(req) {
        seen.push({ tools: req.tools.length, messages: [...req.messages] })
        if (req.tools.length) {
          yield { t: 'text', text: 'let me look' }
          yield { t: 'toolCall', call: { id: `c${seen.length}`, name: 'read_file', args: '{"path":"util.ts"}' } }
        } else yield { t: 'text', text: 'done' }
      },
      models: () => Promise.resolve([]),
    }
    const runs: string[] = []
    const events: ExplainEvent[] = []
    const r = await runExplain(
      provider,
      { model: 'm', system: 's', prompt: 'main', temperature: null, maxCalls: 3, tools: [{ name: 'read_file', description: '', parameters: {}, changes: false }], runTool: async (c) => (runs.push(c.id), 'content') },
      (e) => events.push(e),
      new AbortController().signal,
    )
    expect(seen.map((s) => s.tools)).toEqual([1, 1, 0])
    expect(runs).toEqual(['c1', 'c2'])
    expect(seen[2].messages.at(-1)).toEqual({ role: 'tool', callId: 'c2', name: 'read_file', content: 'content' })
    expect(r.text).toBe('done')
    expect(events.filter((e) => e.t === 'reset')).toHaveLength(2)
  })

  it('builds the system prompt from explain.md and agent.md, with a fallback', () => {
    expect(explainSystemPrompt(' E ', '')).toBe('E')
    expect(explainSystemPrompt('', ' mine ')).toBe(`${FALLBACK_EXPLAIN}\n\n## User instructions\n\nmine`)
  })

  it('adopts an explanation into the conversation without a model call; the next turn carries it', async () => {
    mock = await startMock((_r, res) => sendSse(res, [{ choices: [{ delta: { content: 'ok' } }] }]))
    const service = setup({ providers: [provider()], provider: 'p', model: 'm' }, 'k')
    service.adopt('Explain this item.\n\nPath: C:\\a.txt', '## What it is')
    expect(mock.requests).toHaveLength(0)
    await service.send('why?', '')
    const msgs = mock.requests[0].body.messages
    expect(msgs.slice(1)).toEqual([
      { role: 'user', content: 'Explain this item.\n\nPath: C:\\a.txt' },
      { role: 'assistant', content: '## What it is' },
      { role: 'user', content: 'why?' },
    ])
  })
})
