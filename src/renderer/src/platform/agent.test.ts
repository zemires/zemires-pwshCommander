// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@shared/agent'
import { createTauriAgent, secretToken, tauriFetch } from './agent'
import type { Transport } from './tauri'

type Msg = Record<string, unknown>

/**
 * A fake Tauri whose `agent_http` answers through the request's channel with `serve(request)`'s messages
 * (or rejects with a string, as a Rust Err does); other commands answer with `reply`.
 */
function fake(serve: (req: Msg) => Msg[] | string, reply: (cmd: string, args: Msg) => unknown = () => undefined) {
  const calls: { cmd: string; args: Msg }[] = []
  const channels = new Map<object, (m: Msg) => void>()
  const t: Transport = {
    invoke: async (cmd, raw = {}) => {
      const args = raw as Msg
      calls.push({ cmd, args })
      if (cmd === 'agent_http') {
        const out = serve(args.request as Msg)
        if (typeof out === 'string') throw out
        const post = channels.get(args.events as object)!
        for (const m of out) {
          await Promise.resolve()
          post(m)
        }
        return undefined as never
      }
      return reply(cmd, args) as never
    },
    channel: (onmessage) => {
      const c = {}
      channels.set(c, onmessage as (m: Msg) => void)
      return c
    },
  }
  return { t, calls }
}

const sse = (...chunks: object[]): Msg[] => [
  { t: 'head', status: 200, statusText: 'OK' },
  ...chunks.map((c) => ({ t: 'data', data: `data: ${JSON.stringify(c)}\n\n` })),
  { t: 'data', data: 'data: [DONE]\n\n' },
  { t: 'end' },
]

describe('tauriFetch', () => {
  it('resolves at the head and streams the body', async () => {
    const f = fake(() => [{ t: 'head', status: 201, statusText: 'Created' }, { t: 'data', data: 'ab' }, { t: 'data', data: 'ü\n' }, { t: 'end' }])
    const res = await tauriFetch(f.t)('https://x.example/v1/a', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, body: '{}' })
    expect([res.status, res.statusText, res.ok]).toEqual([201, 'Created', true])
    expect(await res.text()).toBe('abü\n')
    expect(f.calls[0].args.request).toEqual({
      id: 1,
      url: 'https://x.example/v1/a',
      method: 'POST',
      headers: [
        ['authorization', 'Bearer t'],
        ['content-type', 'application/json'],
      ],
      body: '{}',
    })
  })

  it('rejects with Rust’s error before the head, and errors the body after it', async () => {
    await expect(tauriFetch(fake(() => 'Endpoint must be https (http only on this computer)').t)('http://x')).rejects.toThrow('Endpoint must be https')
    const res = await tauriFetch(fake(() => [{ t: 'head', status: 200, statusText: 'OK' }, { t: 'data', data: 'a' }, { t: 'error', message: 'reset' }]).t)('https://x')
    await expect(res.text()).rejects.toThrow('reset')
  })

  it('gives HTTP errors as responses (the providers read them)', async () => {
    const res = await tauriFetch(fake(() => [{ t: 'head', status: 401, statusText: 'Unauthorized' }, { t: 'data', data: 'bad key ***' }, { t: 'end' }]).t)('https://x')
    expect(res.ok).toBe(false)
    expect(await res.text()).toBe('bad key ***')
  })

  it('stops the request in Rust when the signal aborts', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const calls: string[] = []
    const t: Transport = {
      invoke: async (cmd) => {
        calls.push(cmd)
        if (cmd === 'agent_http') await gate
        return undefined as never
      },
      channel: () => ({}),
    }
    const c = new AbortController()
    const p = tauriFetch(t)('https://x', { signal: c.signal })
    c.abort()
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toEqual(['agent_http', 'agent_http_abort'])
    release()
    const pre = new AbortController()
    pre.abort()
    await expect(tauriFetch(t)('https://x', { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('createTauriAgent', () => {
  const config = { agent: { providers: [{ id: 'p', kind: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' }], provider: 'p', model: 'm' } }
  const reply = (has: boolean) => (cmd: string): unknown =>
    ({
      config_raw: config,
      agent_has_key: has,
      agent_instructions: { instructions: 'SHIPPED', overlay: 'MINE' },
      agent_scripts_index: { dir: 'C:\\s', index: '' },
    })[cmd]

  it('runs a turn with a token in place of the key, and a tool call through onAgent', async () => {
    let turn = 0
    const f = fake(
      () =>
        turn++ === 0
          ? sse({ choices: [{ delta: { content: 'Looking' } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_context', arguments: '{}' } }] } }] })
          : sse({ choices: [{ delta: { content: 'Done.' } }] }),
      reply(true),
    )
    const agent = createTauriAgent(f.t)
    const events: AgentEvent[] = []
    agent.onAgent((e) => {
      events.push(e)
      // Answered at once, from the listener: the loop must already be waiting.
      if (e.t === 'tool') agent.agentToolResult(e.call.id, 'Active panel: C:\\')
    })
    await agent.agentSend('hi', 'ctx')
    await new Promise((r) => setTimeout(r, 0))
    const http = f.calls.filter((c) => c.cmd === 'agent_http').map((c) => c.args.request as { url: string; headers: [string, string][]; body: string })
    expect(http).toHaveLength(2)
    expect(http[0].url).toBe('https://api.openai.com/v1/chat/completions')
    expect(http[0].headers).toContainEqual(['authorization', `Bearer ${secretToken('p')}`])
    const sent = JSON.parse(http[1].body) as { messages: { role: string; content: string }[] }
    expect(sent.messages[0].content).toContain('SHIPPED')
    expect(sent.messages.at(-1)).toMatchObject({ role: 'tool', content: 'Active panel: C:\\' })
    expect(events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join('')).toBe('LookingDone.')
    expect(events.at(-1)).toMatchObject({ t: 'state', state: 'idle' })
  })

  it('says a key is missing without any request', async () => {
    const f = fake(() => sse(), reply(false))
    const agent = createTauriAgent(f.t)
    const events: AgentEvent[] = []
    agent.onAgent((e) => events.push(e))
    await agent.agentSend('hi', '')
    await new Promise((r) => setTimeout(r, 0))
    expect(events).toEqual([{ t: 'state', state: 'error', step: 0, detail: 'No API key stored for OpenAI: add it in Settings → Agent' }])
    expect(f.calls.some((c) => c.cmd === 'agent_http')).toBe(false)
  })

  it('tests a connection and turns Rust’s string errors into Errors', async () => {
    const ok = createTauriAgent(fake(() => [{ t: 'head', status: 200, statusText: 'OK' }, { t: 'data', data: '{"data":[{"id":"b"},{"id":"a"}]}' }, { t: 'end' }], reply(true)).t)
    expect(await ok.agentTest('p')).toEqual({ ok: true, models: ['a', 'b'] })
    const refused = createTauriAgent(fake(() => 'The key of OpenAI is sent only to its own endpoint (https://api.openai.com)', reply(true)).t)
    expect(await refused.agentTest('p')).toEqual({ ok: false, models: [], error: 'The key of OpenAI is sent only to its own endpoint (https://api.openai.com)' })
    const t: Transport = { invoke: () => Promise.reject('No scripts saved yet'), channel: () => ({}) }
    await expect(createTauriAgent(t).openAgentScriptIndex()).rejects.toThrow('No scripts saved yet')
  })
})
