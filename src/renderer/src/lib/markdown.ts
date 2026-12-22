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

/** Whether a link target may open in the browser (http and https only). */
export function isWebUrl(url: string | null | undefined): url is string {
  return !!url && /^https?:\/\/[^\s]+$/i.test(url)
}

/** The fence language of a code element's class (`language-powershell` → `powershell`), or null when there is none. */
export function fenceLanguage(className: string | undefined): string | null {
  const m = /(?:^|\s)language-(\S+)/.exec(className ?? '')
  return m ? m[1] : null
}
