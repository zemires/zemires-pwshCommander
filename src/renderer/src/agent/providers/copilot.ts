// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// GitHub Copilot (#125): its runtime runs the tool loop and keeps the conversation, so it is not a ChatProvider.
// Rust hosts the runtime (src-tauri/src/agent/copilot); the page sends a turn and answers each tool call the
// runtime asks for. These types are the bridge between AgentChat.sendOwned and the Tauri commands.

import type { ToolSpec } from '@shared/agent'

export interface OwnedTurn {
  /** Changes with each new conversation: the runtime starts a new session for it. */
  conversation: string
  model: string
  system: string
  prompt: string
  tools: Pick<ToolSpec, 'name' | 'description' | 'parameters'>[]
  maxSteps: number
}

/** What a turn streams (TurnEvent in copilot/mod.rs). `args` is the tool's arguments as JSON text. */
export type OwnedPart =
  | { t: 'text'; delta: string }
  | { t: 'tool'; id: string; name: string; args: string }
  | { t: 'usage'; input: number; output: number; model?: string | null }
  | { t: 'done' }

export interface OwnedLoop {
  /** Resolves when the runtime is idle again (also after abort()); rejects with the runtime's error. */
  turn(req: OwnedTurn, onPart: (p: OwnedPart) => void): Promise<void>
  toolResult(callId: string, result: string): Promise<void>
  abort(): void
  /** Ends the conversation: the runtime deletes its session. */
  reset(): Promise<void>
  models(): Promise<string[]>
}
