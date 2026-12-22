// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent's system prompt from its parts. Pure: the Tauri build runs it in the page (platform/agent.ts).

import type { Capabilities } from '@shared/agent'

export function buildSystemPrompt(o: {
  instructions: string
  overlay: string
  caps?: Capabilities
  /** The script library: its folder and scripts.md. */
  scripts?: { dir: string; index: string }
  /** The turn's state; null when it comes with each message instead (`withContext`: GitHub Copilot). */
  context: string | null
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
        ...(o.caps.plugins?.trim()
          ? ['### From plugins', 'Instructions and commands of the loaded plugins (their agent.md): use their commands as they describe.', o.caps.plugins.trim()]
          : []),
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
  parts.push(
    o.context === null
      ? '## Current state\n\nEach user message starts with the current state (panels, selection, terminal) under "Current state"; the newest one is what holds now.'
      : `## Current state\n\n${o.context.trim()}`,
  )
  return parts.join('\n\n')
}

/** A user message carrying the turn's state, for a provider whose system prompt is fixed for the conversation. */
export const withContext = (context: string, text: string): string => `## Current state\n\n${context.trim()}\n\n## Message\n\n${text}`
