// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Helpers for the agent's Markdown (rendered by react-markdown with GFM in AgentMarkdown.tsx).

/** A Verb-Noun command at the start (`Get-ChildItem`, `Set-PcKey`). */
const VERB_NOUN = /^[A-Z][a-z]+-[A-Z]\w*(\s|$)/
/** A variable (`$sel`, `${env:x}`, `$(…)`). */
const VARIABLE = /\$[A-Za-z_{(]/
/** A pipe between two commands. */
const PIPE = /\S\s*\|\s*\S/
/** A named parameter after a command (`gci -Force`). */
const PARAMETER = /\S\s+-[A-Za-z]{2,}\b/

/**
 * Whether inline code looks like a PowerShell statement, so it is highlighted as one.
 * File names, paths and single words stay plain.
 */
export function looksLikeStatement(code: string): boolean {
  const s = code.trim()
  if (!s || s.includes('\n')) return false
  return VERB_NOUN.test(s) || VARIABLE.test(s) || PIPE.test(s) || PARAMETER.test(s)
}

/** The language of a fence whose lines are commands to run (RunBlock.tsx). */
export const RUN_FENCE = 'run'

/** One command of a `run` fence: its title (the comment lines above it) and the line. */
export interface RunCommand {
  title: string
  command: string
}

/**
 * The commands of a `run` fence: one per line; `#` lines above a command are its title. A line with control or
 * invisible format characters is left out: it could act as keys in the terminal, or hide what it runs.
 */
export function runCommands(text: string): RunCommand[] {
  const out: RunCommand[] = []
  let title: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('#')) {
      title.push(line.replace(/^#+\s*/, ''))
      continue
    }
    if (line && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line)) out.push({ title: title.join(' '), command: line })
    title = []
  }
  return out
}

/** Whether a link target may open in the browser (http and https only). */
export function isWebUrl(url: string | null | undefined): url is string {
  return !!url && /^https?:\/\/[^\s]+$/i.test(url)
}

/** The fence language of a code element's class (`language-powershell` → `powershell`), or null when there is none. */
export function fenceLanguage(className: string | undefined): string | null {
  const m = /(?:^|\s)language-(\S+)/.exec(className ?? '')
  return m ? m[1] : null
}
