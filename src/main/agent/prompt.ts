// The agent's system prompt: shipped instructions (resources/agent/instructions.md), the live list of
// commands, the user's own instructions (%APPDATA%\pwshCommander\agent.md) and the current state.
// Building it is pure (systemPrompt.ts); reading the instruction files is main's.

import { existsSync, readFileSync } from 'node:fs'

export { buildSystemPrompt } from './systemPrompt'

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
