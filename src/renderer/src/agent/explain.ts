// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The explain viewer's model run (#174, docs/design/specs/2026-12-18-explain-viewer-design.md §4): apart from the
// agent pane's conversation. One call; with parts, one per part and then a combining call (§4.3); with read tools,
// the model may read files of the project before it answers (§4.1). Pure apart from the provider and the tool runner.

import type { ChatMessage, ExplainEvent, ImagePart, ToolCall, ToolSpec, Usage } from '@shared/agent'
import type { ChatProvider } from './providers/types'

/** What an explain run sends. */
export interface ExplainCall {
  model: string
  system: string
  /** The main call's message; with parts, the combining call's, which `combine` completes with their answers. */
  prompt: string
  temperature: number | null
  /** Per-part messages (§4.3), explained first, each on its own. */
  parts?: { title: string; prompt: string }[]
  /** The combining call's message from the parts' answers. */
  combine?: (answers: { title: string; text: string }[]) => string
  /** Calls at most: parts, tool steps and the final call together (≥ 1). */
  maxCalls: number
  /** Images sent with the final call's message (vision). */
  images?: ImagePart[]
  /** Tools for the final call, run by `runTool`; none: no tools. */
  tools?: ToolSpec[]
  runTool?: (call: ToolCall, signal: AbortSignal) => Promise<string>
}

export interface ExplainOutcome {
  text: string
  usage?: Usage
  parts?: { title: string; text: string }[]
}

const addUsage = (a: Usage | undefined, b: Usage | undefined): Usage | undefined =>
  !a ? b : !b ? a : { input: a.input + b.input, output: a.output + b.output, ...(b.model ?? a.model ? { model: b.model ?? a.model } : {}) }

/** One model reply: its text (streamed to `text` when given), tool calls and usage. */
async function once(
  provider: ChatProvider,
  call: ExplainCall,
  messages: ChatMessage[],
  tools: ToolSpec[],
  text: ((delta: string) => void) | null,
  signal: AbortSignal,
): Promise<{ text: string; calls: ToolCall[]; usage?: Usage }> {
  let all = ''
  let usage: Usage | undefined
  const calls: ToolCall[] = []
  for await (const p of provider.stream({ model: call.model, system: call.system, messages, tools, temperature: call.temperature }, signal)) {
    if (p.t === 'text') {
      all += p.text
      text?.(p.text)
    } else if (p.t === 'toolCall') calls.push(p.call)
    else if (p.t === 'done') usage = p.usage
  }
  return usage ? { text: all, calls, usage } : { text: all, calls }
}

/**
 * Streams one explanation through `emit` (text deltas of the final answer, step labels). Rejects on an error or an
 * abort. Parts beyond the call limit are left out, and the combining call says so.
 */
export async function runExplain(provider: ChatProvider, call: ExplainCall, emit: (e: ExplainEvent) => void, signal: AbortSignal): Promise<ExplainOutcome> {
  let usage: Usage | undefined
  let calls = 0
  let prompt = call.prompt
  let answers: { title: string; text: string }[] | undefined
  if (call.parts?.length) {
    // Leave room for the combining call (and a tool step or two when tools are offered).
    const room = Math.max(1, call.maxCalls - 1 - (call.tools?.length ? 1 : 0))
    const parts = call.parts.slice(0, room)
    answers = []
    for (let i = 0; i < parts.length; i++) {
      emit({ t: 'step', label: `Part ${i + 1} of ${parts.length}: ${parts[i].title}` })
      const r = await once(provider, call, [{ role: 'user', content: parts[i].prompt }], [], null, signal)
      calls++
      usage = addUsage(usage, r.usage)
      answers.push({ title: parts[i].title, text: r.text })
    }
    if (parts.length < call.parts.length) answers.push({ title: `${call.parts.length - parts.length} more parts`, text: `(Not read: the limit of ${call.maxCalls} calls per file was reached.)` })
    prompt = call.combine ? call.combine(answers) : prompt
    emit({ t: 'step', label: 'Combining the parts' })
  }
  const messages: ChatMessage[] = [call.images?.length ? { role: 'user', content: prompt, images: call.images } : { role: 'user', content: prompt }]
  const tools = call.tools && call.runTool ? call.tools : []
  let all = ''
  for (;;) {
    const last = calls + 1 >= call.maxCalls
    // On the last call allowed, tools are not offered, so the model answers.
    const r = await once(provider, call, messages, last ? [] : tools, (d) => {
      all += d
      emit({ t: 'text', delta: d })
    }, signal)
    calls++
    usage = addUsage(usage, r.usage)
    if (r.calls.length === 0 || last || !call.runTool) break
    messages.push({ role: 'assistant', content: r.text, toolCalls: r.calls })
    for (const c of r.calls) {
      emit({ t: 'step', label: `Reading: ${c.name}` })
      let result: string
      try {
        result = await call.runTool(c, signal)
      } catch (err) {
        if (signal.aborted) throw err
        result = `Error: ${(err as Error).message}`
      }
      messages.push({ role: 'tool', callId: c.id, name: c.name, content: result })
    }
    // Text before a tool call was thinking aloud: the answer starts after the tools.
    if (all) {
      all = ''
      emit({ t: 'reset' })
    }
  }
  return { text: all, ...(usage ? { usage } : {}), ...(answers ? { parts: answers } : {}) }
}

/** The system prompt of an explain run: the shipped explain.md, then the user's agent.md (language, style). */
export function explainSystemPrompt(explain: string, overlay: string): string {
  const parts = [explain.trim() || FALLBACK_EXPLAIN]
  if (overlay.trim()) parts.push(`## User instructions\n\n${overlay.trim()}`)
  return parts.join('\n\n')
}

/** Used when resources/agent/explain.md is missing (a dev build without resources). */
export const FALLBACK_EXPLAIN =
  'You explain files to a user of a file manager. Use the facts you are given, be concrete, do not repeat the facts table. ' +
  'Answer in Markdown with level 2 headings, no preamble.'
