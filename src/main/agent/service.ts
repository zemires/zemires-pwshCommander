// The agent as main runs it: one conversation, the configured provider and its key, the system prompt.
// index.ts only wires IPC to it. Tools run in the renderer: a tool call goes out as an AgentEvent
// ({t:'tool'}) and its result comes back through toolResult().
// No Node imports: the Tauri build runs the same service in the page (platform/agent.ts), with keys,
// network and files behind Rust commands. Its options may therefore answer asynchronously.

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
import { buildSystemPrompt } from './systemPrompt'
import { createProvider } from './providers'
import type { Fetch } from './providers/types'

type MaybePromise<T> = T | Promise<T>

export interface AgentServiceOptions {
  /** A provider's key, or undefined when none is stored (SecretStore in Electron). */
  secrets: { get(id: string): MaybePromise<string | undefined> }
  config(): MaybePromise<AgentConfig>
  /** The shipped instructions and the user's agent.md, as text. */
  instructions(): MaybePromise<{ instructions: string; overlay: string }>
  emit(e: AgentEvent): void
  fetchImpl?: Fetch
  /** The tools the renderer runs. */
  tools?(): ToolSpec[]
  /** The live list of commands the renderer composed (agentSetCaps). */
  capabilities?(): Capabilities | undefined
  /** The script library's folder and scripts.md, read at every message. */
  scripts?(): MaybePromise<{ dir: string; index: string }>
}

export class AgentService {
  private readonly chat: AgentChat
  private readonly pending = new Map<string, (result: string) => void>()

  constructor(private readonly o: AgentServiceOptions) {
    this.chat = new AgentChat({ emit: (e) => o.emit(e) })
  }

  private async find(id: string): Promise<AgentProvider | undefined> {
    return (await this.o.config()).providers.find((p) => p.id === id)
  }

  private async key(p: AgentProvider): Promise<string | undefined> {
    return this.o.secrets.get(p.id)
  }

  async send(text: string, context: string): Promise<void> {
    const cfg = await this.o.config()
    const p = cfg.providers.find((x) => x.id === cfg.provider)
    const fail = (detail: string): void => this.o.emit({ t: 'state', state: 'error', step: 0, detail })
    if (!p || !cfg.model) return fail('Choose a provider and model in Settings → Agent')
    const key = await this.key(p)
    if (!key && PROVIDER_DEFAULTS[p.kind].needsKey) return fail(`No API key stored for ${p.name}: add it in Settings → Agent`)
    let provider
    try {
      provider = createProvider(p, key, this.o.fetchImpl)
    } catch (e) {
      return fail((e as Error).message)
    }
    const { instructions, overlay } = await this.o.instructions()
    const system = buildSystemPrompt({ instructions, overlay, caps: this.o.capabilities?.(), scripts: await this.o.scripts?.(), context })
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
    const p = await this.find(providerId)
    if (!p) throw new Error(`Unknown provider: ${providerId}`)
    return createProvider(p, await this.key(p), this.o.fetchImpl).models(AbortSignal.timeout(20_000))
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
