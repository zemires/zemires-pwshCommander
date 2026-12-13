// The agent's system prompt: shipped instructions (resources/agent/instructions.md), the live list of
// commands, the user's own instructions (%APPDATA%\pwshCommander\agent.md) and the current state.

import { existsSync, readFileSync } from 'node:fs'

import type { Capabilities } from '../../shared/agent'

export function buildSystemPrompt(o: {
  instructions: string
  overlay: string
  caps?: Capabilities
  /** The script library: its folder and scripts.md. */
  scripts?: { dir: string; index: string }
  context: string
}): string {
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
  if (o.scripts) {
    // scripts.md's own headings move one level down, under this section.
    const index = o.scripts.index
      .replace(/^# .*\n?/m, '')
      .replace(/^<!--[\s\S]*?-->\n?/m, '')
      .replace(/^## /gm, '### ')
      .trim()
    parts.push(
      [
        '## Saved scripts',
        'Reusable scripts saved earlier (scripts.md). Look here before writing a new script: run a saved one with run_script.',
        `Folder: ${o.scripts.dir}`,
        index || 'None saved yet.',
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
