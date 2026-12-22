// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Claude: Anthropic's Messages API with streaming and tool use.

import { checkEndpoint, type AgentProvider, type ChatMessage, type StreamPart, type ToolCall } from '@shared/agent'
import { sseEvents } from '../sse'
import { checkResponse, ProviderError, type ChatProvider, type ChatRequest, type Fetch } from './types'

const VERSION = '2023-06-01'
const MAX_TOKENS = 8192

const trimSlash = (s: string): string => s.replace(/\/+$/, '')

function parseInput(args: string): unknown {
  if (!args.trim()) return {}
  try {
    return JSON.parse(args)
  } catch {
    return {}
  }
}

function wireMessages(messages: ChatMessage[]): unknown[] {
  const out: { role: string; content: unknown }[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      if (!m.images?.length) out.push({ role: 'user', content: m.content })
      // Vision: the images first, then the text, as Anthropic recommends.
      else out.push({ role: 'user', content: [...m.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })), { type: 'text', text: m.content }] })
    } else if (m.role === 'assistant') {
      if (!m.toolCalls?.length) {
        out.push({ role: 'assistant', content: m.content })
        continue
      }
      const blocks: unknown[] = []
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const c of m.toolCalls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: parseInput(c.args) })
      out.push({ role: 'assistant', content: blocks })
    } else {
      const block = { type: 'tool_result', tool_use_id: m.callId, content: m.content }
      const last = out.at(-1)
      if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block)
      else out.push({ role: 'user', content: [block] })
    }
  }
  return out
}

interface Event {
  type?: string
  index?: number
  message?: { usage?: { input_tokens?: number; output_tokens?: number } }
  content_block?: { type?: string; id?: string; name?: string }
  delta?: { type?: string; text?: string; partial_json?: string }
  usage?: { output_tokens?: number }
  error?: { message?: string }
}

export function anthropicProvider(p: AgentProvider, key: string | undefined, fetchImpl: Fetch = fetch): ChatProvider {
  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': VERSION }
    if (key) h['x-api-key'] = key
    return h
  }
  const base = (): string => trimSlash(checkEndpoint(p.baseUrl).href)

  async function* stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamPart> {
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: MAX_TOKENS,
      system: req.system,
      messages: wireMessages(req.messages),
      stream: true,
    }
    if (req.tools.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }))
    if (req.temperature !== null) body.temperature = req.temperature
    const res = await fetchImpl(`${base()}/v1/messages`, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal, redirect: 'error' })
    await checkResponse(res, key)
    if (!res.body) throw new Error('Empty response')

    const open = new Map<number, ToolCall>()
    let input = 0
    let output = 0
    for await (const e of sseEvents(res.body)) {
      signal.throwIfAborted()
      let ev: Event
      try {
        ev = JSON.parse(e.data) as Event
      } catch {
        continue
      }
      switch (ev.type) {
        case 'message_start':
          input = ev.message?.usage?.input_tokens ?? input
          output = ev.message?.usage?.output_tokens ?? output
          break
        case 'content_block_start':
          if (ev.content_block?.type === 'tool_use') {
            open.set(ev.index ?? 0, { id: ev.content_block.id || `call_${ev.index ?? 0}`, name: ev.content_block.name ?? '', args: '' })
          }
          break
        case 'content_block_delta':
          if (ev.delta?.type === 'text_delta' && ev.delta.text) yield { t: 'text', text: ev.delta.text }
          else if (ev.delta?.type === 'input_json_delta') {
            const c = open.get(ev.index ?? 0)
            if (c) c.args += ev.delta.partial_json ?? ''
          }
          break
        case 'content_block_stop': {
          const c = open.get(ev.index ?? 0)
          if (c) {
            open.delete(ev.index ?? 0)
            yield { t: 'toolCall', call: { ...c, args: c.args || '{}' } }
          }
          break
        }
        case 'message_delta':
          output = ev.usage?.output_tokens ?? output
          break
        case 'error':
          throw new ProviderError(0, ev.error?.message ?? 'Stream error')
      }
    }
    signal.throwIfAborted()
    yield input || output ? { t: 'done', usage: { input, output } } : { t: 'done' }
  }

  async function models(signal: AbortSignal): Promise<string[]> {
    const h = headers()
    delete h['content-type']
    const res = await fetchImpl(`${base()}/v1/models?limit=1000`, { headers: h, signal, redirect: 'error' })
    await checkResponse(res, key)
    const v = (await res.json()) as { data?: { id?: string }[] }
    return [...new Set((v.data ?? []).map((m) => m.id ?? '').filter(Boolean))].sort()
  }

  return { stream, models }
}
