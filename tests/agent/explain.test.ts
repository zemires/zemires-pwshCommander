import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_AGENT, type AgentConfig, type StreamPart } from '../../src/shared/agent'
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
    const r = await service.explain('Explain this file.', (d) => deltas.push(d), new AbortController().signal)
    expect(r).toMatchObject({ text: '## What it is\nA note.', provider: 'Local', kind: 'openaiCompatible', model: 'm' })
    expect(deltas.join('')).toBe(r.text)
    const body = mock.requests[0].body
    expect(body.tools).toBeUndefined()
    expect(body.temperature).toBe(0.2)
    expect(body.messages[0]).toEqual({ role: 'system', content: 'EXPLAIN\n\n## User instructions\n\nMINE' })
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'Explain this file.' })
    expect(JSON.stringify(body)).not.toContain('CHAT')
  })

  it('refuses without a provider, without a key, and for GitHub Copilot', async () => {
    const signal = new AbortController().signal
    await expect(setup({}).explain('x', () => undefined, signal)).rejects.toThrow('No agent provider')
    mock = await startMock((_r, res) => sendSse(res, []))
    await expect(setup({ providers: [provider({ kind: 'openai' })], provider: 'p', model: 'm' }).explain('x', () => undefined, signal)).rejects.toThrow('No API key stored for Local')
    await expect(setup({ providers: [provider({ kind: 'copilot', name: 'GitHub Copilot' })], provider: 'p', model: 'auto' }).explain('x', () => undefined, signal)).rejects.toThrow(
      'Explain does not work with GitHub Copilot yet',
    )
    expect(mock.requests).toHaveLength(0)
  })

  it('streams deltas and stops when aborted', async () => {
    const call = { model: 'm', system: 's', prompt: 'p', temperature: null }
    const done = await runExplain(fakeProvider([{ t: 'text', text: 'a' }, { t: 'text', text: 'b' }, { t: 'done', usage: { input: 3, output: 2 } }]), call, () => undefined, new AbortController().signal)
    expect(done).toEqual({ text: 'ab', usage: { input: 3, output: 2 } })
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const ctl = new AbortController()
    const seen: string[] = []
    const run = runExplain(fakeProvider([{ t: 'text', text: 'a' }, { t: 'text', text: 'b' }], gate), call, (d) => seen.push(d), ctl.signal)
    await new Promise((r) => setTimeout(r, 5))
    ctl.abort()
    open()
    await expect(run).rejects.toThrow('aborted')
    expect(seen).toEqual(['a'])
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
