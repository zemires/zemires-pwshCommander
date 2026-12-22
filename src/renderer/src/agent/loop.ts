// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent loop: one conversation, the model asked again after each round of tool calls.
// Tools run in the renderer (ToolRunner); this module only keeps the history and drives the provider.

import type { AgentEvent, ChatMessage, ToolCall, ToolSpec, Usage } from '@shared/agent'
import type { ChatProvider } from './providers/types'
import type { OwnedLoop } from './providers/copilot'

export type ToolRunner = (call: ToolCall, signal: AbortSignal) => Promise<string>

/** A turn of a provider that runs the loop itself (GitHub Copilot): it keeps the history, we run the tools. */
export interface OwnedSendOptions {
  loop: OwnedLoop
  model: string
  system: string
  tools: ToolSpec[]
  maxSteps: number
  runTool: ToolRunner
  /** What goes to the runtime instead of `text` (the text with the turn's state). */
  prompt?: string
}

export interface SendOptions {
  provider: ChatProvider
  model: string
  system: string
  tools: ToolSpec[]
  temperature: number | null
  maxSteps: number
  runTool: ToolRunner
}

const size = (m: ChatMessage): number =>
  m.content.length + (m.role === 'assistant' ? (m.toolCalls ?? []).reduce((n, c) => n + c.name.length + c.args.length, 0) : 0)

/** The newest whole turns (a user message and what follows it) that fit in maxChars; the last turn always. */
export function trimTurns(messages: ChatMessage[], maxChars: number): ChatMessage[] {
  const starts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []))
  let total = messages.reduce((n, m) => n + size(m), 0)
  let from = 0
  for (let t = 0; t < starts.length - 1 && total > maxChars; t++) {
    const next = starts[t + 1]
    for (let i = from; i < next; i++) total -= size(messages[i])
    from = next
  }
  return messages.slice(from)
}

const isAbort = (e: unknown, signal: AbortSignal): boolean => signal.aborted || (e instanceof Error && e.name === 'AbortError')

export class AgentChat {
  readonly messages: ChatMessage[] = []
  running = false
  private controller: AbortController | undefined
  private generation = 0
  /** Names this chat's conversations for a runtime that keeps them (a page reload starts another). */
  private readonly id = Math.random().toString(36).slice(2, 10)
  private readonly maxContextChars: number
  private readonly maxToolResultChars: number

  constructor(private readonly opts: { emit(e: AgentEvent): void; maxContextChars?: number; maxToolResultChars?: number }) {
    this.maxContextChars = opts.maxContextChars ?? 200_000
    this.maxToolResultChars = opts.maxToolResultChars ?? 20_000
  }

  private truncate(s: string): string {
    const n = s.length - this.maxToolResultChars
    return n > 0 ? `${s.slice(0, this.maxToolResultChars)}… [truncated ${n} chars]` : s
  }

  async send(text: string, o: SendOptions): Promise<void> {
    if (this.running) throw new Error('Agent is busy')
    this.running = true
    const controller = new AbortController()
    this.controller = controller
    const { signal } = controller
    const emit = this.opts.emit
    // A reset() while this run unwinds starts a new conversation: nothing of this run may land in it.
    const generation = this.generation
    const push = (m: ChatMessage): void => {
      if (generation === this.generation) this.messages.push(m)
    }
    push({ role: 'user', content: text })
    try {
      for (let step = 1; ; step++) {
        emit({ t: 'state', state: 'thinking', step })
        let reply = ''
        const calls: ToolCall[] = []
        let usage: Usage | undefined
        try {
          const req = { model: o.model, system: o.system, messages: trimTurns(this.messages, this.maxContextChars), tools: o.tools, temperature: o.temperature }
          for await (const p of o.provider.stream(req, signal)) {
            if (p.t === 'text') {
              reply += p.text
              emit({ t: 'text', delta: p.text })
            } else if (p.t === 'toolCall') calls.push(p.call)
            else usage = p.usage
          }
        } catch (e) {
          if (isAbort(e, signal)) {
            if (reply) push({ role: 'assistant', content: `${reply} [cancelled]` })
            emit({ t: 'state', state: 'idle', step })
          } else emit({ t: 'state', state: 'error', step, detail: (e as Error).message })
          return
        }
        push(calls.length ? { role: 'assistant', content: reply, toolCalls: calls } : { role: 'assistant', content: reply })
        if (calls.length === 0) {
          emit(usage ? { t: 'done', usage } : { t: 'done' })
          emit({ t: 'state', state: 'idle', step })
          return
        }
        // On the last step a tool's result could not reach the model any more: do not run (or ask about) it.
        const last = step >= o.maxSteps
        for (const call of calls) {
          if (signal.aborted || last) {
            push({ role: 'tool', callId: call.id, name: call.name, content: last ? `Not run: the step limit (${o.maxSteps}) was reached.` : 'cancelled by user' })
            continue
          }
          emit({ t: 'tool', call })
          emit({ t: 'state', state: 'tool', step, detail: call.name })
          let result: string
          try {
            result = await o.runTool(call, signal)
          } catch (e) {
            result = signal.aborted ? 'cancelled by user' : `Error: ${(e as Error).message}`
          }
          if (signal.aborted) result = 'cancelled by user'
          push({ role: 'tool', callId: call.id, name: call.name, content: this.truncate(result) })
        }
        if (signal.aborted) {
          emit({ t: 'state', state: 'idle', step })
          return
        }
        if (last) {
          const note = `Stopped after ${o.maxSteps} steps.`
          push({ role: 'assistant', content: note })
          emit({ t: 'text', delta: `\n\n${note}` })
          emit({ t: 'done' })
          emit({ t: 'state', state: 'idle', step })
          return
        }
      }
    } finally {
      this.running = false
      if (this.controller === controller) this.controller = undefined
    }
  }
  /** The conversation's id for a runtime that keeps it: new after each reset(). */
  get conversation(): string {
    return `${this.id}-${this.generation}`
  }

  /**
   * One message to a provider that runs the tool loop (GitHub Copilot). Each tool call it asks for is a step:
   * emitted, run and answered here; the runtime stops after `maxSteps` tool turns.
   */
  async sendOwned(text: string, o: OwnedSendOptions): Promise<void> {
    if (this.running) throw new Error('Agent is busy')
    this.running = true
    const controller = new AbortController()
    this.controller = controller
    const { signal } = controller
    const emit = this.opts.emit
    const generation = this.generation
    const push = (m: ChatMessage): void => {
      if (generation === this.generation) this.messages.push(m)
    }
    push({ role: 'user', content: text })
    let step = 1
    let reply = ''
    let usage: Usage | undefined
    const tools: Promise<void>[] = []
    const onAbort = (): void => o.loop.abort()
    signal.addEventListener('abort', onAbort)
    emit({ t: 'state', state: 'thinking', step })
    try {
      const req = {
        conversation: this.conversation,
        model: o.model,
        system: o.system,
        prompt: this.takePending(o.prompt ?? text),
        tools: o.tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
        maxSteps: o.maxSteps,
      }
      await o.loop.turn(req, (p) => {
        if (p.t === 'text') {
          reply += p.delta
          emit({ t: 'text', delta: p.delta })
        } else if (p.t === 'usage') {
          // One usage per model call: the turn's total, and the model that answered last.
          const model = p.model ?? usage?.model
          usage = { input: (usage?.input ?? 0) + p.input, output: (usage?.output ?? 0) + p.output, ...(model ? { model } : {}) }
        } else if (p.t === 'tool') {
          const call: ToolCall = { id: p.id, name: p.name, args: p.args }
          push({ role: 'assistant', content: reply, toolCalls: [call] })
          reply = ''
          step++
          emit({ t: 'tool', call })
          emit({ t: 'state', state: 'tool', step, detail: call.name })
          tools.push(
            o
              .runTool(call, signal)
              .catch((e: unknown) => (signal.aborted ? 'cancelled by user' : `Error: ${(e as Error).message}`))
              .then(async (result) => {
                if (signal.aborted) return
                const content = this.truncate(result)
                push({ role: 'tool', callId: call.id, name: call.name, content })
                emit({ t: 'state', state: 'thinking', step })
                await o.loop.toolResult(call.id, content).catch(() => undefined)
              }),
          )
        }
      })
      await Promise.all(tools)
      if (signal.aborted) {
        if (reply) push({ role: 'assistant', content: `${reply} [cancelled]` })
        emit({ t: 'state', state: 'idle', step })
        return
      }
      push({ role: 'assistant', content: reply })
      emit(usage ? { t: 'done', usage } : { t: 'done' })
      emit({ t: 'state', state: 'idle', step })
    } catch (e) {
      if (signal.aborted) emit({ t: 'state', state: 'idle', step })
      else emit({ t: 'state', state: 'error', step, detail: (e as Error).message })
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.running = false
      if (this.controller === controller) this.controller = undefined
    }
  }

  /**
   * Adds an exchange that happened elsewhere (the explain viewer, #174) to the conversation, without a model call.
   * A runtime that keeps its own history (Copilot) cannot be written to: the text waits in `pendingContext` and goes
   * in front of the next message, once (`takePending`).
   */
  adopt(user: string, assistant: string): void {
    if (this.running) throw new Error('Agent is busy')
    this.messages.push({ role: 'user', content: user }, { role: 'assistant', content: assistant })
    const block = `${user}\n\nYour answer then:\n\n${assistant}`
    this.pendingContext = this.pendingContext ? `${this.pendingContext}\n\n${block}` : block
  }

  /** What adopt() left for a runtime that keeps its own history, once. */
  private takePending(prompt: string): string {
    const p = this.pendingContext
    this.pendingContext = ''
    return p ? `Earlier in this conversation (shown here, not sent before):\n\n${p}\n\n---\n\n${prompt}` : prompt
  }

  private pendingContext = ''

  cancel(): void {
    this.controller?.abort()
  }

  reset(): void {
    this.cancel()
    this.generation++
    this.messages.length = 0
    this.pendingContext = ''
  }
}
