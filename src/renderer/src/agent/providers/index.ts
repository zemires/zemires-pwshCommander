// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { AgentProvider } from '@shared/agent'
import { anthropicProvider } from './anthropic'
import { ollamaProvider } from './ollama'
import { openAiProvider } from './openai'
import type { ChatProvider, Fetch } from './types'

/** The provider for a configured endpoint; key = its API key or token (none for keyless local servers). */
export function createProvider(p: AgentProvider, key: string | undefined, fetchImpl?: Fetch): ChatProvider {
  switch (p.kind) {
    case 'anthropic':
      return anthropicProvider(p, key, fetchImpl)
    case 'ollama':
      return ollamaProvider(p, key, fetchImpl)
    default:
      return openAiProvider(p, key, fetchImpl)
  }
}
