// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// What every model provider offers the agent loop.

import type { ChatMessage, StreamPart, ToolSpec } from '@shared/agent'

export interface ChatRequest {
  model: string
  system: string
  messages: ChatMessage[]
  tools: ToolSpec[]
  temperature: number | null
}

export interface ChatProvider {
  /** Streams one model reply: text deltas, then the complete tool calls, then done. */
  stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamPart>
  /** Model ids the endpoint offers, sorted. */
  models(signal: AbortSignal): Promise<string[]>
}

export type Fetch = typeof fetch

/** An HTTP or API error of a provider (status 0: an error inside the stream). */
export class ProviderError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

/** A tool call's arguments as an object, for the APIs that take no JSON text; {} when they do not parse. */
export function parseInput(args: string): unknown {
  if (!args.trim()) return {}
  try {
    return JSON.parse(args)
  } catch {
    return {}
  }
}

/** Replaces every occurrence of the secret in a text (error bodies sometimes echo the key). */
export function hideSecret(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('***') : text
}

/** How the model APIs say that a request is longer than the model's context. */
const CONTEXT_EXCEEDED =
  /context_length_exceeded|exceed_context_size|longer than the (model's )?context|maximum context length|exceeds the (available|model's|maximum) context|prompt is too long|context (window|length) (exceeded|is full)/i

/** The message for a conversation the context cannot hold; contextLength: the setting, for a provider that has it. */
export function contextFull(contextLength?: number): string {
  return contextLength
    ? `The conversation does not fit the context of ${contextLength.toLocaleString('en-US')} tokens. Raise "Context length" in Settings → Agent (it needs more memory), choose a model with a longer context, or start a new chat (/clear).`
    : "The conversation is longer than the model's context. Start a new chat (/clear), or choose a model or server setting with a longer context."
}

/**
 * Throws a ProviderError for a non-2xx response: what to do when the context is too short, else the body's start
 * with the key hidden.
 */
export async function checkResponse(res: Response, secret: string | undefined, contextLength?: number): Promise<void> {
  if (res.ok) return
  const body = await res.text().catch(() => '')
  if ((res.status === 400 || res.status === 413) && CONTEXT_EXCEEDED.test(body)) throw new ProviderError(res.status, contextFull(contextLength))
  throw new ProviderError(res.status, hideSecret(`${res.status} ${res.statusText}: ${body.slice(0, 500)}`.trim(), secret))
}
