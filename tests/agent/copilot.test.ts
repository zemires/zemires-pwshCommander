// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// GitHub Copilot (#125): its runtime runs the tool loop; the page runs the tools. A fake runtime stands in for
// the Rust side (src-tauri/src/agent/copilot): it streams parts and waits for tool results as the runtime does.
import { describe, expect, it } from 'vitest'
import { DEFAULT_AGENT, type AgentConfig, type AgentEvent, type ToolCall } from '../../src/shared/agent'
import { AgentService } from '../../src/renderer/src/agent/service'
import type { OwnedLoop, OwnedPart, OwnedTurn } from '../../src/renderer/src/agent/providers/copilot'

type Script = (emit: (p: OwnedPart) => void, tool: (id: string, name: string, args: object) => Promise<string>) => Promise<void>

/** A runtime that plays `script` for each turn and records what it was sent. */
function fakeRuntime(script: Script): OwnedLoop & { turns: OwnedTurn[]; results: [string, string][]; resets: number; aborted: boolean } {
  const waiting = new Map<string, (r: string) => void>()
  let stop: (() => void) | undefined
  const rt = {
    turns: [] as OwnedTurn[],
    results: [] as [string, string][],
    resets: 0,
    aborted: false,
    async turn(req: OwnedTurn, onPart: (p: OwnedPart) => void): Promise<void> {
      rt.turns.push(req)
      const stopped = new Promise<void>((r) => (stop = r))
      const tool = (id: string, name: string, args: object): Promise<string> =>
        new Promise((resolve) => {
          waiting.set(id, resolve)
          onPart({ t: 'tool', id, name, args: JSON.stringify(args) })
        })
      // An abort ends the turn without "done", as the runtime's abort does.
      await Promise.race([script(onPart, tool), stopped])
    },
    async toolResult(callId: string, result: string): Promise<void> {
      rt.results.push([callId, result])
      const w = waiting.get(callId)
      if (!w) throw new Error('This tool call is no longer waiting')
      waiting.delete(callId)
      w(result)
    },
    abort(): void {
      rt.aborted = true
      stop?.()
    },
    async reset(): Promise<void> {
      rt.resets++
    },
    async models(): Promise<string[]> {
      return ['auto', 'gpt-5']
    },
  }
  return rt
}

const copilot = { id: 'gh', kind: 'copilot' as const, name: 'GitHub Copilot', baseUrl: '' }

function setup(runtime: OwnedLoop, config: Partial<AgentConfig> = {}): { service: AgentService; events: AgentEvent[] } {
  const events: AgentEvent[] = []
  let service!: AgentService
  service = new AgentService({
    secrets: { get: () => undefined },
    config: () => ({ ...DEFAULT_AGENT, providers: [copilot], provider: 'gh', model: 'auto', ...config }),
    instructions: () => ({ instructions: 'SHIPPED', overlay: '' }),
    emit: (e) => {
      events.push(e)
      // The store runs tools; here every tool answers at once.
      if (e.t === 'tool') queueMicrotask(() => service.toolResult(e.call.id, `ran ${e.call.name}`))
    },
    tools: () => [{ name: 'list_dir', description: 'Lists a folder', parameters: { type: 'object' }, changes: false }],
    copilot: runtime,
  })
  return { service, events }
}

describe('GitHub Copilot (runtime runs the loop)', () => {
  it('needs no key and sends the state with the message, not in the system prompt', async () => {
    const rt = fakeRuntime(async (emit) => {
      emit({ t: 'text', delta: 'hello' })
      emit({ t: 'usage', input: 10, output: 2, model: 'GPT-5 mini' })
      emit({ t: 'done' })
    })
    const { service, events } = setup(rt)
    await service.send('hi', 'Active panel: C:\\work')
    const turn = rt.turns[0]
    expect(turn.model).toBe('auto')
    expect(turn.system).toContain('SHIPPED')
    expect(turn.system).not.toContain('C:\\work')
    expect(turn.prompt).toContain('Active panel: C:\\work')
    expect(turn.prompt.endsWith('hi')).toBe(true)
    expect(turn.tools).toEqual([{ name: 'list_dir', description: 'Lists a folder', parameters: { type: 'object' } }])
    expect(turn.maxSteps).toBe(DEFAULT_AGENT.maxSteps)
    expect(events).toContainEqual({ t: 'text', delta: 'hello' })
    expect(events).toContainEqual({ t: 'done', usage: { input: 10, output: 2, model: 'GPT-5 mini' } })
    expect(events.at(-1)).toMatchObject({ t: 'state', state: 'idle' })
  })

  it('runs the tools the runtime asks for and sends their results back', async () => {
    const rt = fakeRuntime(async (emit, tool) => {
      const r = await tool('call-1', 'list_dir', { path: '.' })
      emit({ t: 'usage', input: 5, output: 1 })
      emit({ t: 'text', delta: `saw ${r}` })
      emit({ t: 'usage', input: 7, output: 3, model: 'Claude' })
      emit({ t: 'done' })
    })
    const { service, events } = setup(rt)
    await service.send('list', '')
    const call: ToolCall = { id: 'call-1', name: 'list_dir', args: '{"path":"."}' }
    expect(events).toContainEqual({ t: 'tool', call })
    expect(events).toContainEqual({ t: 'state', state: 'tool', step: 2, detail: 'list_dir' })
    expect(rt.results).toEqual([['call-1', 'ran list_dir']])
    expect(events).toContainEqual({ t: 'text', delta: 'saw ran list_dir' })
    expect(events).toContainEqual({ t: 'done', usage: { input: 12, output: 4, model: 'Claude' } })
  })

  it('reports the runtime error', async () => {
    const rt = fakeRuntime(async () => {
      throw new Error('GitHub Copilot: sign in with GitHub in Settings → Agent')
    })
    const { service, events } = setup(rt)
    await service.send('hi', '')
    expect(events.at(-1)).toEqual({ t: 'state', state: 'error', step: 1, detail: 'GitHub Copilot: sign in with GitHub in Settings → Agent' })
  })

  it('Stop aborts the runtime and ends idle', async () => {
    let started!: () => void
    const going = new Promise<void>((r) => (started = r))
    const rt = fakeRuntime(async (emit) => {
      emit({ t: 'text', delta: 'part' })
      started()
      await new Promise(() => undefined)
    })
    const { service, events } = setup(rt)
    const sent = service.send('hi', '')
    await going
    service.cancel()
    await sent
    expect(rt.aborted).toBe(true)
    expect(events.at(-1)).toMatchObject({ t: 'state', state: 'idle' })
    expect(events.some((e) => e.t === 'done')).toBe(false)
  })

  it('a new conversation gets a new id, and the runtime drops the old session', async () => {
    const rt = fakeRuntime(async (emit) => emit({ t: 'done' }))
    const { service } = setup(rt)
    await service.send('a', '')
    await service.send('b', '')
    service.reset()
    await service.send('c', '')
    const [a, b, c] = rt.turns.map((t) => t.conversation)
    expect(a).toBe(b)
    expect(c).not.toBe(a)
    expect(rt.resets).toBe(1)
  })

  it('lists models through the runtime', async () => {
    const { service } = setup(fakeRuntime(async () => undefined))
    expect(await service.test('gh')).toEqual({ ok: true, models: ['auto', 'gpt-5'] })
  })

  it('says so when the build has no runtime bridge', async () => {
    const events: AgentEvent[] = []
    const service = new AgentService({
      secrets: { get: () => undefined },
      config: () => ({ ...DEFAULT_AGENT, providers: [copilot], provider: 'gh', model: 'auto' }),
      instructions: () => ({ instructions: '', overlay: '' }),
      emit: (e) => events.push(e),
    })
    await service.send('hi', '')
    expect(events.at(-1)).toEqual({ t: 'state', state: 'error', step: 0, detail: 'GitHub Copilot is not available in this build' })
  })

  it('sends an adopted explanation in front of the next message, once (#174)', async () => {
    const rt = fakeRuntime(async (emit) => emit({ t: 'done' }))
    const { service } = setup(rt)
    service.adopt('Explain this item.\n\nPath: C:\\a.txt', '## What it is\nA note.')
    await service.send('and the next one?', '')
    expect(rt.turns[0].prompt).toContain('Earlier in this conversation')
    expect(rt.turns[0].prompt).toContain('Path: C:\\a.txt')
    expect(rt.turns[0].prompt).toContain('Your answer then:\n\n## What it is')
    expect(rt.turns[0].prompt.endsWith('and the next one?')).toBe(true)
    await service.send('more', '')
    expect(rt.turns[1].prompt).not.toContain('Earlier in this conversation')
    service.adopt('u', 'a')
    service.reset()
    await service.send('fresh', '')
    expect(rt.turns[2].prompt).not.toContain('Earlier in this conversation')
  })
})
