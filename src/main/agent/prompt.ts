// The agent's system prompt: shipped instructions (resources/agent/instructions.md), the live list of
// commands, the user's own instructions (%APPDATA%\pwshCommander\agent.md) and the current state.

import { existsSync, readFileSync } from 'node:fs'

/** Preformatted blocks generated from the running session (bridge op agentCaps, Phase 3). */
export interface Capabilities {
  cmdlets: string
  commands: string
  actions: string
}

export function buildSystemPrompt(o: { instructions: string; overlay: string; caps?: Capabilities; context: string }): string {
  const parts = [o.instructions.trim()]
  if (o.caps) {
    parts.push(
      [
        '## Available commands',
        '### pwshCommander cmdlets',
        o.caps.cmdlets.trim(),
        '### Commands from keys.ps1',
        o.caps.commands.trim(),
        '### UI actions',
        o.caps.actions.trim(),
      ].join('\n\n'),
    )
  }
  if (o.overlay.trim()) parts.push(`## User instructions\n\n${o.overlay.trim()}`)
  parts.push(`## Current state\n\n${o.context.trim()}`)
  return parts.join('\n\n')
}

const readText = (path: string): string => {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  } catch {
    return ''
  }
}

export function readInstructions(defaultPath: string, userPath: string): { instructions: string; overlay: string } {
  return { instructions: readText(defaultPath), overlay: readText(userPath) }
}
