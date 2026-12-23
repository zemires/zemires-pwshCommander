// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Ollama's own chat API (/api/chat, JSON lines). Its OpenAI-compatible endpoint (/v1) ignores num_ctx, so a model
// would run with Ollama's default context, which can be too short for the agent's instructions and tools.

import { checkEndpoint, contextLengthOf, type AgentProvider, type ChatMessage, type StreamPart } from '@shared/agent'
import { jsonLines } from '../jsonLines'
import { parseJson } from './openai'
import { checkResponse, contextFull, parseInput, ProviderError, type ChatProvider, type ChatRequest, type Fetch } from './types'

/** The server's address: the configured base URL (…/v1, as other OpenAI-style clients take it) without its /v1. */
const root = (p: AgentProvider): string => checkEndpoint(p.baseUrl).href.replace(/\/+$/, '').replace(/\/v1$/, '')

function wireMessages(system: string, messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (m.role === 'user') out.push(m.images?.length ? { role: 'user', content: m.content, images: m.images.map((i) => i.data) } : { role: 'user', content: m.content })
    else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.callId, tool_name: m.name, content: m.content })
    else if (m.toolCalls?.length) {
      out.push({ role: 'assistant', content: m.content, tool_calls: m.toolCalls.map((c) => ({ id: c.id, function: { name: c.name, arguments: parseInput(c.args) } })) })
    } else out.push({ role: 'assistant', content: m.content })
  }
  return out
}

interface Line {
  message?: { content?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] }
  done?: boolean
  done_reason?: string
  prompt_eval_count?: number
  eval_count?: number
  error?: string
}

export function ollamaProvider(p: AgentProvider, key: string | undefined, fetchImpl: Fetch = fetch): ChatProvider {
  const auth: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {}
  const contextLength = contextLengthOf(p)

  async function* stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamPart> {
    const body: Record<string, unknown> = {
      model: req.model,
      stream: true,
      messages: wireMessages(req.system, req.messages),
      options: { num_ctx: contextLength, ...(req.temperature !== null ? { temperature: req.temperature } : {}) },
      // An error instead of messages dropped without a word: the agent trims the history itself (loop.ts).
      truncate: false,
      shift: false,
    }
    if (req.tools.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
    const res = await fetchImpl(`${root(p)}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body), signal, redirect: 'error' })
    await checkResponse(res, key, contextLength)
    if (!res.body) throw new Error('Empty response')

    let calls = 0
    let usage: { input: number; output: number } | undefined
    for await (const v of jsonLines(res.body)) {
      signal.throwIfAborted()
      const line = v as Line
      if (line.error) throw new ProviderError(0, line.error)
      if (line.message?.content) yield { t: 'text', text: line.message.content }
      for (const c of line.message?.tool_calls ?? []) {
        // Older versions send no ids.
        yield { t: 'toolCall', call: { id: c.id || `call_${calls}`, name: c.function?.name ?? '', args: JSON.stringify(c.function?.arguments ?? {}) } }
        calls++
      }
      if (line.done) {
        // No answer length is asked for, so "length" means that the context ran full.
        if (line.done_reason === 'length') throw new ProviderError(0, contextFull(contextLength))
        usage = { input: line.prompt_eval_count ?? 0, output: line.eval_count ?? 0 }
      }
    }
    signal.throwIfAborted()
    yield usage ? { t: 'done', usage } : { t: 'done' }
  }

  async function models(signal: AbortSignal): Promise<string[]> {
    const url = `${root(p)}/api/tags`
    const res = await fetchImpl(url, { headers: auth, signal, redirect: 'error' })
    await checkResponse(res, key)
    const v = parseJson(url, await res.text()) as { models?: { name?: string }[] }
    return [...new Set((v.models ?? []).map((m) => m.name ?? '').filter(Boolean))].sort()
  }

  return { stream, models }
}
