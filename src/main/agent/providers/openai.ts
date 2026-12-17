// Chat Completions (OpenAI's wire format): OpenAI, Azure AI Foundry / Azure OpenAI, Ollama (/v1), GitHub
// Models and any OpenAI-compatible endpoint.

import { checkEndpoint, type AgentProvider, type ChatMessage, type StreamPart, type ToolCall } from '../../../shared/agent'
import { sseEvents } from '../sse'
import { checkResponse, type ChatProvider, type ChatRequest, type Fetch } from './types'

const AZURE_API_VERSION = '2024-10-21'

const trimSlash = (s: string): string => s.replace(/\/+$/, '')

function headers(p: AgentProvider, key: string | undefined): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' }
  if (key) {
    if (p.kind === 'azure') h['api-key'] = key
    else h.authorization = `Bearer ${key}`
  }
  if (p.kind === 'githubModels') {
    h.accept = 'application/vnd.github+json'
    h['x-github-api-version'] = '2022-11-28'
  }
  return h
}

/**
 * A JSON answer, or an error that says what came instead. GitHub retired GitHub Models on 2026-07-30: its
 * catalog now answers 200 with the text "OK", so that provider gets a message saying so.
 */
export function parseJson(p: AgentProvider, url: string, text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    if (p.kind === 'githubModels')
      throw new Error('GitHub Models was retired by GitHub on 30 July 2026 and no longer answers. Use another provider (Azure AI Foundry, OpenAI, Anthropic, Ollama).')
    const shown = text.trim().replace(/\s+/g, ' ').slice(0, 80)
    throw new Error(`${url} did not answer with JSON${shown ? `: "${shown}"` : ' (empty answer)'}`)
  }
}

function chatUrl(p: AgentProvider): string {
  const base = trimSlash(checkEndpoint(p.baseUrl).href)
  if (p.kind === 'azure' && p.deployment) {
    const v = encodeURIComponent(p.apiVersion || AZURE_API_VERSION)
    return `${base}/openai/deployments/${encodeURIComponent(p.deployment)}/chat/completions?api-version=${v}`
  }
  return `${base}/chat/completions`
}

function wireMessages(system: string, messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content })
    else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.callId, content: m.content })
    else if (m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args } })),
      })
    } else out.push({ role: 'assistant', content: m.content })
  }
  return out
}

interface Delta {
  content?: string | null
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
}

interface Chunk {
  choices?: { delta?: Delta }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null
  error?: { message?: string }
}

export function openAiProvider(p: AgentProvider, key: string | undefined, fetchImpl: Fetch = fetch): ChatProvider {
  async function* stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamPart> {
    const body: Record<string, unknown> = {
      model: req.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: wireMessages(req.system, req.messages),
    }
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
    }
    if (req.temperature !== null) body.temperature = req.temperature
    const res = await fetchImpl(chatUrl(p), { method: 'POST', headers: headers(p, key), body: JSON.stringify(body), signal, redirect: 'error' })
    await checkResponse(res, key)
    if (!res.body) throw new Error('Empty response')

    const calls = new Map<number, ToolCall>()
    let usage: { input: number; output: number } | undefined
    for await (const e of sseEvents(res.body)) {
      signal.throwIfAborted()
      let chunk: Chunk
      try {
        chunk = JSON.parse(e.data) as Chunk
      } catch {
        continue
      }
      if (chunk.error?.message) throw new Error(chunk.error.message)
      if (chunk.usage) usage = { input: chunk.usage.prompt_tokens ?? 0, output: chunk.usage.completion_tokens ?? 0 }
      const d = chunk.choices?.[0]?.delta
      if (!d) continue
      if (d.content) yield { t: 'text', text: d.content }
      for (const tc of d.tool_calls ?? []) {
        const i = tc.index ?? 0
        const c = calls.get(i) ?? { id: '', name: '', args: '' }
        if (tc.id) c.id = tc.id
        if (tc.function?.name) c.name += tc.function.name
        if (tc.function?.arguments) c.args += tc.function.arguments
        calls.set(i, c)
      }
    }
    signal.throwIfAborted()
    for (const [i, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      yield { t: 'toolCall', call: { id: c.id || `call_${i}`, name: c.name, args: c.args || '{}' } }
    }
    yield usage ? { t: 'done', usage } : { t: 'done' }
  }

  async function getJson(url: string, signal: AbortSignal): Promise<unknown> {
    const h = headers(p, key)
    delete h['content-type']
    const res = await fetchImpl(url, { headers: h, signal, redirect: 'error' })
    await checkResponse(res, key)
    return parseJson(p, url, await res.text())
  }

  async function models(signal: AbortSignal): Promise<string[]> {
    const base = checkEndpoint(p.baseUrl)
    let ids: string[] = []
    if (p.kind === 'azure' && p.deployment) ids = [p.deployment]
    else if (p.kind === 'ollama') {
      const v = (await getJson(`${base.origin}/api/tags`, signal)) as { models?: { name?: string }[] }
      ids = (v.models ?? []).map((m) => m.name ?? '')
    } else if (p.kind === 'githubModels') {
      const v = (await getJson(`${base.origin}/catalog/models`, signal)) as { id?: string }[]
      ids = (Array.isArray(v) ? v : []).map((m) => m.id ?? '')
    } else {
      const v = (await getJson(`${trimSlash(base.href)}/models`, signal)) as { data?: { id?: string }[] }
      ids = (v.data ?? []).map((m) => m.id ?? '')
    }
    return [...new Set(ids.filter(Boolean))].sort()
  }

  return { stream, models }
}
