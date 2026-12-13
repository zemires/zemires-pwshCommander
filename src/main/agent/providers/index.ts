import type { AgentProvider } from '../../../shared/agent'
import { anthropicProvider } from './anthropic'
import { openAiProvider } from './openai'
import type { ChatProvider, Fetch } from './types'

/** The provider for a configured endpoint; key = its API key or token (none for keyless local servers). */
export function createProvider(p: AgentProvider, key: string | undefined, fetchImpl?: Fetch): ChatProvider {
  switch (p.kind) {
    case 'anthropic':
      return anthropicProvider(p, key, fetchImpl)
    case 'copilot':
      throw new Error('GitHub Copilot sign-in comes in a later version')
    default:
      return openAiProvider(p, key, fetchImpl)
  }
}
