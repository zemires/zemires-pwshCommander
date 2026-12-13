// The agent as main runs it: one conversation, the configured provider and its key, the system prompt.
// index.ts only wires IPC to it. Tools run in the renderer: a tool call goes out as an AgentEvent
// ({t:'tool'}) and its result comes back through toolResult().

import {
  PROVIDER_DEFAULTS,
  type AgentConfig,
  type AgentEvent,
  type AgentProvider,
  type Capabilities,
  type ToolCall,
  type ToolSpec,
} from '../../shared/agent'
import { AgentChat } from './loop'
import { buildSystemPrompt, readInstructions } from './prompt'
import { createProvider } from './providers'
import type { Fetch } from './providers/types'
import type { SecretStore } from './secrets'

export interface AgentServiceOptions {
  secrets: SecretStore
  config(): AgentConfig
  /** The shipped instructions and the user's agent.md. */
  instructionsPaths(): { def: string; user: string }
  emit(e: AgentEvent): void
  fetchImpl?: Fetch
  /** The tools the renderer runs. */
  tools?(): ToolSpec[]
  /** The live list of commands the renderer composed (agentSetCaps). */
  capabilities?(): Capabilities | undefined
  /** The script library's folder and scripts.md, read at every message. */
  scripts?(): { dir: string; index: string }
}

export class AgentService {
  private readonly chat: AgentChat
  private readonly pending = new Map<string, (result: string) => void>()

  constructor(private readonly o: AgentServiceOptions) {
    this.chat = new AgentChat({ emit: (e) => o.emit(e) })
  }

  private find(id: string): AgentProvider | undefined {
    return this.o.config().providers.find((p) => p.id === id)
  }

  private key(p: AgentProvider): string | undefined {
    return this.o.secrets.get(p.id)
  }

  async send(text: string, context: string): Promise<void> {
    const cfg = this.o.config()
    const p = this.find(cfg.provider)
    const fail = (detail: string): void => this.o.emit({ t: 'state', state: 'error', step: 0, detail })
    if (!p || !cfg.model) return fail('Choose a provider and model in Settings → Agent')
    const key = this.key(p)
    if (!key && PROVIDER_DEFAULTS[p.kind].needsKey) return fail(`No API key stored for ${p.name}: add it in Settings → Agent`)
    let provider
    try {
      provider = createProvider(p, key, this.o.fetchImpl)
    } catch (e) {
      return fail((e as Error).message)
    }
    const paths = this.o.instructionsPaths()
    const { instructions, overlay } = readInstructions(paths.def, paths.user)
    const system = buildSystemPrompt({ instructions, overlay, caps: this.o.capabilities?.(), scripts: this.o.scripts?.(), context })
    await this.chat.send(text, {
      provider,
      model: cfg.model,
      system,
      tools: this.o.tools?.() ?? [],
      temperature: cfg.temperature,
      maxSteps: cfg.maxSteps,
      runTool: (call, signal) => this.waitForTool(call, signal),
    })
  }

  /** Resolves when the renderer sends the call's result (the loop has already emitted {t:'tool'}). */
  private waitForTool(call: ToolCall, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const done = (): void => {
        this.pending.delete(call.id)
        signal.removeEventListener('abort', abort)
      }
      const abort = (): void => {
        done()
        reject(new Error('cancelled'))
      }
      this.pending.set(call.id, (result) => {
        done()
        resolve(result)
      })
      signal.addEventListener('abort', abort)
    })
  }

  toolResult(callId: string, result: string): void {
    this.pending.get(callId)?.(result)
  }

  get running(): boolean {
    return this.chat.running
  }

  cancel(): void {
    this.chat.cancel()
  }

  reset(): void {
    this.chat.reset()
  }

  async models(providerId: string): Promise<string[]> {
    const p = this.find(providerId)
    if (!p) throw new Error(`Unknown provider: ${providerId}`)
    return createProvider(p, this.key(p), this.o.fetchImpl).models(AbortSignal.timeout(20_000))
  }

  /** Lists the models as a connection test; never throws. */
  async test(providerId: string): Promise<{ ok: boolean; models: string[]; error?: string }> {
    try {
      return { ok: true, models: await this.models(providerId) }
    } catch (e) {
      return { ok: false, models: [], error: (e as Error).message }
    }
  }
}
