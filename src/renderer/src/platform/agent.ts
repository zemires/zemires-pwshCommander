// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent in the Tauri build. The conversation runs in the page with AgentService (src/renderer/src/agent)
// (loop, providers, SSE, system prompt). Rust holds what the page must not: the keys, which it puts into
// requests itself (a header carries secretToken(id) instead), the HTTP calls and the agent's files (src-tauri/src/agent).
import { AgentService } from '../agent/service'
import { turnLog } from '../lib/logEvents'
import type { AgentEvent, Capabilities, CopilotCode, CopilotRuntime } from '@shared/agent'
import type { OwnedLoop, OwnedPart } from '../agent/providers/copilot'
import { AGENT_TOOLS } from '@shared/agentTools'
import { mergeConfig } from '@shared/config'
import type { PcApi } from '@shared/ipc'
import type { Transport } from './tauri'

/** Stands for a provider's key in a header; Rust replaces it (src-tauri/src/agent/http.rs). */
export const secretToken = (id: string): string => `{{pc-secret:${id}}}`

type HttpEvent = { t: 'head'; status: number; statusText: string } | { t: 'data'; data: string } | { t: 'end' } | { t: 'error'; message: string }

const NULL_BODY = new Set([101, 103, 204, 205, 304])

/** A failed invoke rejects with the Rust command's plain string: callers read .message. */
export const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)))

function abortError(signal: AbortSignal | null | undefined): unknown {
  return signal?.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

/**
 * A fetch over the `agent_http` command: the response's head resolves it, the body streams as it comes.
 * Covers what the providers use: method, headers, a string body, the signal; redirects fail in Rust.
 */
export function tauriFetch(t: Transport): typeof fetch {
  let next = 1
  return ((input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const id = next++
    const signal = init.signal
    if (signal?.aborted) return Promise.reject(abortError(signal))
    const headers = [...new Headers(init.headers).entries()]
    const stop = (): void => void t.invoke('agent_http_abort', { id }).catch(() => undefined)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let open = true
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c
      },
      cancel: () => {
        open = false
        stop()
      },
    })
    const enc = new TextEncoder()
    const fail = (e: unknown): void => {
      if (!open) return
      open = false
      try {
        controller.error(e)
      } catch {
        // already closed
      }
    }
    return new Promise<Response>((resolve, reject) => {
      let head = false
      const onAbort = (): void => {
        stop()
        if (!head) reject(abortError(signal))
        else fail(abortError(signal))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const done = (): void => signal?.removeEventListener('abort', onAbort)
      const events = t.channel<HttpEvent>((m) => {
        if (m.t === 'head') {
          head = true
          const status = m.status
          resolve(new Response(NULL_BODY.has(status) ? null : body, { status, statusText: m.statusText }))
        } else if (m.t === 'data') {
          if (open) controller.enqueue(enc.encode(m.data))
        } else if (m.t === 'end') {
          done()
          if (open) {
            open = false
            controller.close()
          }
        } else {
          done()
          fail(new Error(m.message))
        }
      })
      const request = { id, url: String(input), method: init.method ?? 'GET', headers, body: typeof init.body === 'string' ? init.body : null }
      // Errors before the head (endpoint, key, connection, redirect) reject the call; later ones come as events.
      t.invoke('agent_http', { request, events }).catch((e: unknown) => {
        done()
        if (!head) reject(asError(e))
        else fail(asError(e))
      })
    })
  }) as typeof fetch
}

type AgentApi = Pick<
  PcApi,
  | 'agentSend'
  | 'agentCancel'
  | 'agentReset'
  | 'agentToolResult'
  | 'onAgent'
  | 'agentModels'
  | 'agentTest'
  | 'agentSetSecret'
  | 'agentSecretStatus'
  | 'openAgentInstructions'
  | 'agentInstructionsPath'
  | 'agentSetCaps'
  | 'agentScriptSave'
  | 'agentScriptInfo'
  | 'agentExplain'
  | 'agentAdopt'
  | 'explainCacheGet'
  | 'explainCachePut'
  | 'explainCacheClear'
  | 'openAgentScripts'
  | 'openAgentScriptIndex'
  | 'copilotStatus'
  | 'copilotRuntimeInstall'
  | 'copilotRuntimeCancel'
  | 'copilotRuntimeRemove'
  | 'copilotSignIn'
  | 'copilotSignInCancel'
  | 'copilotSignOut'
>

/** GitHub Copilot's runtime over the agent_copilot_* commands (src-tauri/src/agent/copilot). */
export function copilotLoop(t: Transport): OwnedLoop {
  const call = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => t.invoke<T>(cmd, args).catch((e: unknown) => Promise.reject(asError(e)))
  return {
    turn: (request, onPart) => call('agent_copilot_turn', { request, events: t.channel<OwnedPart>(onPart) }),
    toolResult: (callId, result) => call('agent_copilot_tool_result', { callId, result }),
    abort: () => void call('agent_copilot_abort').catch(() => undefined),
    reset: () => call('agent_copilot_reset'),
    models: () => call('agent_copilot_models'),
  }
}

export function createTauriAgent(t: Transport, fetchImpl: typeof fetch = tauriFetch(t)): AgentApi {
  const call = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => t.invoke<T>(cmd, args).catch((e: unknown) => Promise.reject(asError(e)))
  const listeners = new Set<(e: AgentEvent) => void>()
  let caps: Capabilities | undefined
  const logTurn = turnLog((fields) => void t.invoke('log_event', { event: 'agentTurn', fields }).catch(() => undefined))
  const service = new AgentService({
    secrets: { get: async (id) => ((await call<boolean>('agent_has_key', { id })) ? secretToken(id) : undefined) },
    config: async () => mergeConfig(await call('config_raw')).agent,
    instructions: () => call('agent_instructions'),
    // Delivered after the caller's turn, as IPC events are: a tool result sent from a listener then finds
    // the loop already waiting for it.
    emit: (e) =>
      queueMicrotask(() => {
        logTurn(e)
        for (const l of listeners) l(e)
      }),
    fetchImpl,
    tools: () => AGENT_TOOLS,
    capabilities: () => caps,
    scripts: () => call('agent_scripts_index'),
    copilot: copilotLoop(t),
  })
  return {
    agentSend: (text, context) => service.send(text, context),
    agentCancel: () => service.cancel(),
    agentReset: () => service.reset(),
    agentToolResult: (callId, result) => service.toolResult(callId, result),
    onAgent: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    agentModels: (id) => service.models(id),
    agentTest: (id) => service.test(id),
    agentSetSecret: (id, key) => call('agent_set_secret', { id, key }),
    agentSecretStatus: () => call('agent_secret_status'),
    openAgentInstructions: () => call('open_agent_instructions'),
    agentInstructionsPath: () => call('agent_instructions_path'),
    agentSetCaps: (c) => {
      caps = c
    },
    agentScriptSave: (name, description, script) => call('agent_script_save', { name, description, script }),
    agentScriptInfo: (name) => call('agent_script_info', { name }),
    agentExplain: (req, emit, signal) => service.explain(req, emit, signal),
    agentAdopt: async (user, assistant) => service.adopt(user, assistant),
    explainCacheGet: (key) => call('explain_cache_get', { key }),
    explainCachePut: (key, value) => call('explain_cache_put', { key, value }),
    explainCacheClear: () => call('explain_cache_clear'),
    openAgentScripts: () => call('open_agent_scripts'),
    openAgentScriptIndex: () => call('open_agent_script_index'),
    copilotStatus: () => call('agent_copilot_status'),
    copilotRuntimeInstall: (progress) => call('agent_copilot_runtime_install', { events: t.channel<CopilotRuntime>(progress) }),
    copilotRuntimeCancel: () => call('agent_copilot_runtime_cancel'),
    copilotRuntimeRemove: () => call('agent_copilot_runtime_remove'),
    copilotSignIn: (code) => call('agent_copilot_sign_in', { events: t.channel<{ t: 'code' } & CopilotCode>((e) => code({ userCode: e.userCode, verificationUri: e.verificationUri, expiresIn: e.expiresIn })) }),
    copilotSignInCancel: () => call('agent_copilot_sign_in_cancel'),
    copilotSignOut: () => call('agent_copilot_sign_out'),
  }
}
