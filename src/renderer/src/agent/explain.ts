// The explain viewer's model run (#174, docs/design/specs/2026-12-18-explain-viewer-design.md §4): one call to the
// provider, apart from the agent pane's conversation, no tools. Pure apart from the provider it is given.

import type { Usage } from '@shared/agent'
import type { ChatProvider } from './providers/types'

/** What an explain run sends: the system prompt and one user message. */
export interface ExplainCall {
  model: string
  system: string
  prompt: string
  temperature: number | null
}

/** Streams one explanation: `text` gets each delta. Rejects on an error or abort (with what came so far lost). */
export async function runExplain(
  provider: ChatProvider,
  call: ExplainCall,
  text: (delta: string) => void,
  signal: AbortSignal,
): Promise<{ text: string; usage?: Usage }> {
  let all = ''
  let usage: Usage | undefined
  const req = { model: call.model, system: call.system, messages: [{ role: 'user' as const, content: call.prompt }], tools: [], temperature: call.temperature }
  for await (const p of provider.stream(req, signal)) {
    if (p.t === 'text') {
      all += p.text
      text(p.text)
    } else if (p.t === 'done') usage = p.usage
    // A tool call cannot happen (no tools were offered); one that does is ignored.
  }
  return usage ? { text: all, usage } : { text: all }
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
