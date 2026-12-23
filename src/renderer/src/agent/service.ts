// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent: one conversation, the configured provider and its key, the system prompt. It runs in the page
// (platform/agent.ts wires it to window.pc). Tools run in the store: a tool call goes out as an AgentEvent
// ({t:'tool'}) and its result comes back through toolResult(). Keys, network and files are behind Rust
// commands (src-tauri/src/agent), so its options may answer asynchronously.

import {
  PROVIDER_DEFAULTS,
  contextLengthOf,
  ownsLoop,
  type AgentConfig,
  type AgentEvent,
  type AgentProvider,
  type Capabilities,
  type ExplainEvent,
  type ExplainRequest,
  type ExplainResult,
  type ToolCall,
  type ToolSpec,
} from '@shared/agent'
import { AgentChat } from './loop'
import { explainSystemPrompt, runExplain } from './explain'
import { buildSystemPrompt, withContext } from './systemPrompt'
import { createProvider } from './providers'
import type { Fetch } from './providers/types'
import type { OwnedLoop } from './providers/copilot'

type MaybePromise<T> = T | Promise<T>

export interface AgentServiceOptions {
  /** A provider's key, or undefined when none is stored (secrets.json, kept by Rust). */
  secrets: { get(id: string): MaybePromise<string | undefined> }
  config(): MaybePromise<AgentConfig>
  /** The shipped instructions, the user's agent.md and the explain viewer's explain.md, as text. */
  instructions(): MaybePromise<{ instructions: string; overlay: string; explain?: string }>
  emit(e: AgentEvent): void
  fetchImpl?: Fetch
  /** The tools the renderer runs. */
  tools?(): ToolSpec[]
  /** The live list of commands the renderer composed (agentSetCaps). */
  capabilities?(): Capabilities | undefined
  /** The script library's folder and scripts.md, read at every message. */
  scripts?(): MaybePromise<{ dir: string; index: string }>
  /** GitHub Copilot's runtime (Rust), which runs the tool loop itself. */
  copilot?: OwnedLoop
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
    if (ownsLoop(p.kind)) {
      const loop = this.o.copilot
      if (!loop) return fail(`${p.name} is not available in this build`)
      const { instructions, overlay } = await this.o.instructions()
      // The runtime keeps the system prompt for the whole conversation, so the turn's state rides on the message.
      const system = buildSystemPrompt({ instructions, overlay, caps: this.o.capabilities?.(), scripts: await this.o.scripts?.(), context: null })
      await this.chat.sendOwned(text, {
        loop,
        model: cfg.model,
        system,
        tools: this.o.tools?.() ?? [],
        maxSteps: cfg.maxSteps,
        runTool: (call, signal) => this.waitForTool(call, signal),
        prompt: withContext(context, text),
      })
      return
    }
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
      contextLength: contextLengthOf(p),
      maxSteps: cfg.maxSteps,
      runTool: (call, signal) => this.waitForTool(call, signal),
    })
  }

  /**
   * One explanation for the explain viewer (#174): the provider and model in use, no tools, apart from the chat.
   * `text` gets the deltas. Rejects when no provider is set up, for GitHub Copilot (its runtime keeps one session,
   * the chat's), on errors and on abort.
   */
  async explain(req: ExplainRequest, emit: (e: ExplainEvent) => void, signal: AbortSignal): Promise<ExplainResult> {
    const cfg = await this.o.config()
    const p = cfg.providers.find((x) => x.id === cfg.provider)
    if (!p || !cfg.model) throw new Error('No agent provider: set one up in Settings → Agent')
    if (ownsLoop(p.kind)) throw new Error(`Explain does not work with ${p.name} yet: choose another provider in Settings → Agent`)
    const key = await this.key(p)
    if (!key && PROVIDER_DEFAULTS[p.kind].needsKey) throw new Error(`No API key stored for ${p.name}: add it in Settings → Agent`)
    const provider = createProvider(p, key, this.o.fetchImpl)
    const { explain = '', overlay } = await this.o.instructions()
    const r = await runExplain(provider, { ...req, model: cfg.model, system: explainSystemPrompt(explain, overlay), temperature: cfg.temperature }, emit, signal)
    return { ...r, provider: p.name, kind: p.kind, model: cfg.model }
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

  /** An explanation handed over from the explain viewer (#174): added to the conversation, no model call. */
  adopt(user: string, assistant: string): void {
    this.chat.adopt(user, assistant)
  }

  get running(): boolean {
    return this.chat.running
  }

  cancel(): void {
    this.chat.cancel()
  }

  reset(): void {
    this.chat.reset()
    // The runtime's session (and its transcript) goes with the conversation.
    void this.o.copilot?.reset().catch(() => undefined)
  }

  async models(providerId: string): Promise<string[]> {
    const p = await this.find(providerId)
    if (!p) throw new Error(`Unknown provider: ${providerId}`)
    if (ownsLoop(p.kind)) {
      if (!this.o.copilot) throw new Error(`${p.name} is not available in this build`)
      return this.o.copilot.models()
    }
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
