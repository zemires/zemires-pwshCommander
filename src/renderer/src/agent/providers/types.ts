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

/** Replaces every occurrence of the secret in a text (error bodies sometimes echo the key). */
export function hideSecret(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('***') : text
}

/** Throws a ProviderError for a non-2xx response, with the body's start and the key hidden. */
export async function checkResponse(res: Response, secret: string | undefined): Promise<void> {
  if (res.ok) return
  const body = await res.text().catch(() => '')
  throw new ProviderError(res.status, hideSecret(`${res.status} ${res.statusText}: ${body.slice(0, 500)}`.trim(), secret))
}
