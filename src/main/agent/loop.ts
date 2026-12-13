// The agent loop: one conversation, the model asked again after each round of tool calls.
// Tools run in the renderer (ToolRunner); this module only keeps the history and drives the provider.

import type { AgentEvent, ChatMessage, ToolCall, ToolSpec, Usage } from '../../shared/agent'
import type { ChatProvider } from './providers/types'

export type ToolRunner = (call: ToolCall, signal: AbortSignal) => Promise<string>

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
    this.messages.push({ role: 'user', content: text })
    let step = 0
    try {
      while (true) {
        if (step >= o.maxSteps) {
          this.messages.push({ role: 'assistant', content: `Stopped after ${o.maxSteps} steps.` })
          emit({ t: 'state', state: 'idle', step })
          return
        }
        step++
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
            if (reply) this.messages.push({ role: 'assistant', content: `${reply} [cancelled]` })
            emit({ t: 'state', state: 'idle', step })
          } else emit({ t: 'state', state: 'error', step, detail: (e as Error).message })
          return
        }
        this.messages.push(calls.length ? { role: 'assistant', content: reply, toolCalls: calls } : { role: 'assistant', content: reply })
        if (calls.length === 0) {
          emit(usage ? { t: 'done', usage } : { t: 'done' })
          emit({ t: 'state', state: 'idle', step })
          return
        }
        for (const call of calls) {
          if (signal.aborted) {
            this.messages.push({ role: 'tool', callId: call.id, name: call.name, content: 'cancelled by user' })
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
          this.messages.push({ role: 'tool', callId: call.id, name: call.name, content: this.truncate(result) })
        }
        if (signal.aborted) {
          emit({ t: 'state', state: 'idle', step })
          return
        }
      }
    } finally {
      this.running = false
      if (this.controller === controller) this.controller = undefined
    }
  }

  cancel(): void {
    this.controller?.abort()
  }

  reset(): void {
    this.cancel()
    this.messages.length = 0
  }
}
