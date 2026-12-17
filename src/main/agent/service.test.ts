import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_AGENT, type AgentConfig, type AgentEvent } from '../../shared/agent'
import { SecretStore, type Cipher } from './secrets'
import { readInstructions } from './prompt'
import { AgentService } from './service'
import { sendSse, startMock, type Mock } from './testServer'

const plain: Cipher = { available: () => true, encrypt: (t) => Buffer.from(t), decrypt: (b) => b.toString() }

let mock: Mock | undefined
afterEach(async () => {
  await mock?.close()
  mock = undefined
})

function setup(config: Partial<AgentConfig>, key?: string): { service: AgentService; events: AgentEvent[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'pc-agent-'))
  const secrets = new SecretStore(join(dir, 'secrets.json'), plain)
  if (key) secrets.set('p', key)
  writeFileSync(join(dir, 'instructions.md'), 'SHIPPED')
  writeFileSync(join(dir, 'agent.md'), 'MINE')
  const events: AgentEvent[] = []
  const service = new AgentService({
    secrets,
    config: () => ({ ...DEFAULT_AGENT, ...config }),
    instructions: () => readInstructions(join(dir, 'instructions.md'), join(dir, 'agent.md')),
    emit: (e) => events.push(e),
  })
  return { service, events, dir }
}

const provider = (over: object = {}): AgentConfig['providers'][number] => ({ id: 'p', kind: 'openaiCompatible', name: 'Local', baseUrl: mock!.url + '/v1', ...over })

describe('AgentService', () => {
  it('asks for a provider and model first', async () => {
    const { service, events } = setup({})
    await service.send('hi', '')
    expect(events).toEqual([{ t: 'state', state: 'error', step: 0, detail: 'Choose a provider and model in Settings → Agent' }])
  })

  it('says when a key is missing', async () => {
    mock = await startMock((_r, res) => sendSse(res, []))
    const { service, events } = setup({ providers: [provider({ kind: 'openai' })], provider: 'p', model: 'm' })
    await service.send('hi', '')
    expect(events.at(-1)).toEqual({ t: 'state', state: 'error', step: 0, detail: 'No API key stored for Local: add it in Settings → Agent' })
    expect(mock.requests).toHaveLength(0)
  })

  it('streams a reply with the assembled system prompt', async () => {
    mock = await startMock((_r, res) => sendSse(res, [{ choices: [{ delta: { content: 'hello' } }] }]))
    const { service, events } = setup({ providers: [provider()], provider: 'p', model: 'm', temperature: 0.1 }, 'k')
    await service.send('hi', 'Active panel: C:\\work')
    expect(events).toContainEqual({ t: 'text', delta: 'hello' })
    expect(events.at(-1)).toMatchObject({ t: 'state', state: 'idle' })
    const body = mock.requests[0].body
    expect(body.model).toBe('m')
    expect(body.temperature).toBe(0.1)
    const system: string = body.messages[0].content
    expect(system.indexOf('SHIPPED')).toBeLessThan(system.indexOf('MINE'))
    expect(system).toContain('Active panel: C:\\work')
    expect(mock.requests[0].headers.authorization).toBe('Bearer k')
  })

  it('test() reports an HTTP error without the key', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(401)
      res.end('wrong key: k-secret')
    })
    const { service } = setup({ providers: [provider()] }, 'k-secret')
    const r = await service.test('p')
    expect(r.ok).toBe(false)
    expect(r.models).toEqual([])
    expect(r.error).toContain('401')
    expect(r.error).not.toContain('k-secret')
  })

  it('test() lists models when it works', async () => {
    mock = await startMock((_r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'x' }] }))
    })
    const { service } = setup({ providers: [provider()] })
    expect(await service.test('p')).toEqual({ ok: true, models: ['x'] })
    expect(await service.test('missing')).toEqual({ ok: false, models: [], error: 'Unknown provider: missing' })
  })

  it('ignores a tool result nobody waits for', () => {
    const { service } = setup({})
    expect(() => service.toolResult('nope', 'x')).not.toThrow()
  })
})
